'use strict';
const config = require('../config');
const orders = require('./orders');

let stripe = null;
if (config.stripeSecretKey) {
  const Stripe = require('stripe');
  stripe = new Stripe(config.stripeSecretKey);
}

const provider = stripe ? 'stripe' : 'demo';

/** Start payment for a pending order; returns the URL to send the buyer to. */
async function startCheckout(order, beat) {
  if (!stripe) return `/checkout/demo/${order.access_token}`;
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    customer_email: order.email,
    client_reference_id: order.number,
    line_items: [{
      quantity: 1,
      price_data: {
        currency: order.currency,
        unit_amount: order.price_cents,
        product_data: {
          name: `${order.beat_title} | ${order.license_name}`,
          description: `Beat license by ${beat.producer}`,
        },
      },
    }],
    metadata: { order_id: String(order.id), order_number: order.number },
    ...(config.stripeAutomaticTax ? { automatic_tax: { enabled: true }, billing_address_collection: 'required' } : {}),
    payment_intent_data: { metadata: { order_id: String(order.id), order_number: order.number } },
    success_url: `${config.baseUrl}/orders/${order.access_token}?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${config.baseUrl}/checkout?beat=${encodeURIComponent(beat.slug)}&license=${order.license_id}&canceled=1`,
    expires_at: Math.floor(Date.now() / 1000) + 60 * 60, // 1 hour
  });
  orders.setPaymentRef(order.id, session.id);
  return session.url;
}

function amounts(session) {
  return { taxCents: session.total_details?.amount_tax ?? 0, totalCents: session.amount_total ?? undefined };
}

/** Called on the success redirect so buyers see downloads even before the webhook lands. */
async function confirmSession(order, sessionId) {
  if (!stripe || !sessionId || order.status === 'paid' || order.payment_ref !== sessionId) return order;
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  if (session.payment_status === 'paid' && String(session.metadata?.order_id) === String(order.id)) {
    return orders.fulfill(order.id, session.id, amounts(session));
  }
  return order;
}

/** Handle a Stripe webhook. rawBody must be the unparsed request body. */
async function handleWebhook(rawBody, signature) {
  if (!stripe || !config.stripeWebhookSecret) {
    const e = new Error('Stripe webhooks are not configured.');
    e.status = 400;
    throw e;
  }
  let event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, config.stripeWebhookSecret);
  } catch (err) {
    const e = new Error(`Webhook signature verification failed: ${err.message}`);
    e.status = 400;
    throw e;
  }
  const session = event.data.object;
  const orderId = Number(session?.metadata?.order_id);
  if (!orderId) return;
  switch (event.type) {
    case 'checkout.session.completed':
      if (session.payment_status === 'paid') await orders.fulfill(orderId, session.id, amounts(session));
      break;
    case 'checkout.session.async_payment_succeeded':
      await orders.fulfill(orderId, session.id, amounts(session));
      break;
    case 'checkout.session.async_payment_failed':
      orders.markStatus(orderId, 'failed');
      break;
    case 'checkout.session.expired':
      orders.markStatus(orderId, 'canceled');
      break;
    default:
      break;
  }
}

module.exports = { provider, startCheckout, confirmSession, handleWebhook, amounts };
