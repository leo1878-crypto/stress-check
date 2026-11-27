export const config = { runtime: 'edge' };

// Subscription-style one-time plans for the check-in app paywall.
// Currency is forced to USD here, server-side, so the hosted Stripe
// Checkout page can never present rubles (the old hardcoded
// buy.stripe.com Payment Links were created in RUB in the dashboard).
// Amounts are in cents and match the prices shown in index.html.
const PLANS = {
  week_promo:       { amount: 590,   name: 'Nervous System — Week (promo)' },
  week_full:        { amount: 790,   name: 'Nervous System — Week' },
  month:            { amount: 990,   name: 'Nervous System — Month' },
  year:             { amount: 13900, name: 'Nervous System — Year' },
  year_after_month: { amount: 13900, name: 'Nervous System — Year' },
};

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export default async function handler(req) {
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      },
    });
  }

  if (req.method !== 'POST') {
    return json(405, { error: 'Method not allowed' });
  }

  const STRIPE_KEY = process.env.STRIPE_SECRET_KEY || '';
  if (!STRIPE_KEY) {
    return json(503, { error: 'Stripe is not configured (STRIPE_SECRET_KEY).' });
  }

  let body;
  try {
    body = await req.json();
  } catch (e) {
    return json(400, { error: 'Invalid JSON body.' });
  }

  const planKey = String(body.plan || 'month').trim();
  const plan = PLANS[planKey] || PLANS.month;
  const resolvedKey = PLANS[planKey] ? planKey : 'month';
  const email = String(body.email || '').trim();
  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

  const origin = (process.env.SITE_ORIGIN || 'https://www.drdangeli.com').replace(/\/$/, '');
  const successUrl = origin + '/?status=success&sub=' + encodeURIComponent(resolvedKey) + '&session_id={CHECKOUT_SESSION_ID}';
  const cancelUrl = origin + '/?status=cancel';

  // Markers so the Stripe webhook treats this as a real check-in subscription
  // (NOT the metod4r landing flow, which the webhook deliberately ignores).
  const metadata = {
    plan: resolvedKey,
    source: 'subscribe_app',
    flow: 'app_subscription',
    site: 'drdangeli.com',
  };
  if (emailValid) metadata.email = email.slice(0, 254);

  const params = new URLSearchParams();
  params.append('mode', 'payment');
  if (emailValid) params.append('customer_email', email);
  params.append('client_reference_id', 'sub-' + resolvedKey + '-' + Date.now());
  params.append('success_url', successUrl);
  params.append('cancel_url', cancelUrl);
  Object.keys(metadata).forEach((k) => {
    params.append('metadata[' + k + ']', metadata[k]);
    params.append('payment_intent_data[metadata][' + k + ']', metadata[k]);
  });

  params.append('line_items[0][quantity]', '1');
  params.append('line_items[0][price_data][currency]', 'usd');
  params.append('line_items[0][price_data][unit_amount]', String(plan.amount));
  params.append('line_items[0][price_data][product_data][name]', plan.name);
  params.append('line_items[0][price_data][product_data][metadata][plan]', resolvedKey);

  try {
    const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + STRIPE_KEY,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });
    const data = await res.json();
    if (!res.ok || !data.url) {
      const msg = (data && data.error && data.error.message) ? data.error.message : 'Stripe error';
      return json(502, { error: String(msg).slice(0, 200) });
    }
    return json(200, { url: data.url, id: data.id });
  } catch (e) {
    return json(502, { error: 'Network error talking to Stripe.' });
  }
}
