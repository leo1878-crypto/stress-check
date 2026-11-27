export const config = { runtime: 'edge' };

// --- Stripe signature verification (edge / Web Crypto) ---
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function verifyStripeSignature(payload, header, secret) {
  // header format: "t=1234567890,v1=hexsig[,v1=hexsig2]"
  const parts = {};
  String(header).split(',').forEach((kv) => {
    const idx = kv.indexOf('=');
    if (idx === -1) return;
    const k = kv.slice(0, idx).trim();
    const v = kv.slice(idx + 1).trim();
    if (!k) return;
    (parts[k] = parts[k] || []).push(v);
  });
  const t = parts.t && parts.t[0];
  const sigs = parts.v1 || [];
  if (!t || sigs.length === 0) return false;

  const signedPayload = t + '.' + payload;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signedPayload));
  const expected = Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, '0')).join('');

  for (const s of sigs) {
    if (timingSafeEqual(s, expected)) return true;
  }
  return false;
}

export default async function handler(req) {
  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  const body = await req.text();

  // --- Verify the event really came from Stripe ---
  // Monitor mode by default: compute validity and log it, but still process,
  // so provisioning can't break if STRIPE_WEBHOOK_SECRET doesn't match the
  // live endpoint. Set STRIPE_SIG_ENFORCE=true to start rejecting fakes.
  const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
  const ENFORCE_SIG = String(process.env.STRIPE_SIG_ENFORCE || '').toLowerCase() === 'true';
  const sigHeader = req.headers.get('stripe-signature') || '';
  let sigValid = null;
  if (WEBHOOK_SECRET && sigHeader) {
    try { sigValid = await verifyStripeSignature(body, sigHeader, WEBHOOK_SECRET); }
    catch (e) { sigValid = false; }
  }
  if (sigValid === false) {
    console.log('stripe-signature INVALID', JSON.stringify({ enforce: ENFORCE_SIG }));
    if (ENFORCE_SIG) return new Response('Invalid signature', { status: 400 });
  } else if (sigValid === null) {
    console.log('stripe-signature NOT CHECKED', JSON.stringify({ hasSecret: !!WEBHOOK_SECRET, hasHeader: !!sigHeader }));
    if (ENFORCE_SIG && WEBHOOK_SECRET) return new Response('Missing signature', { status: 400 });
  }

  let event;
  try {
    event = JSON.parse(body);
  } catch (err) {
    return new Response('Invalid JSON', { status: 400 });
  }

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

  const headers = {
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    'Prefer': 'return=representation'
  };

  // ============================================================
  // CHECKOUT COMPLETED (new subscription)
  // ============================================================
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;

    // Method 4R landing (/metod4r) — must NOT grant check-in subscription
    // (amount 7000 would otherwise match the "week" plan threshold >= 700).
    // Markers set by api/checkout.js: product / source / flow / client_reference_id.
    const meta0 = session.metadata || {};
    const ref0 = String(session.client_reference_id || '');
    const isMetod4rLanding =
      meta0.product === 'metod4r_usd' ||
      meta0.source === 'metod4r_landing' ||
      meta0.flow === 'landing_metod4r' ||
      ref0.indexOf('metod4r-') === 0;
    if (isMetod4rLanding) {
      // Ops alert for Method 4R is handled on bot.tatyanadangeli.com/webhooks/stripe.
      // This endpoint only acknowledges and skips check-in fulfillment.
      console.log(
        'metod4r_landing ignored for check-in (bot owns this flow)',
        session.id,
        meta0.email || session.customer_email || ''
      );
      return new Response(JSON.stringify({ received: true, ignored: 'metod4r_landing' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const email = session.customer_email || (session.customer_details && session.customer_details.email) || (session.metadata && session.metadata.email) || '';
    const customerId = session.customer || '';
    const subscriptionId = session.subscription || '';
    const now = new Date();

    // FIX: Determine plan by amount instead of metadata (metadata.plan is often empty with Payment Links)
    const amountTotal = session.amount_total || 0;
    // One-time prices: $5.90=590 week_promo, $7.90=790 week, $9.90=990 month, $139=13900 year
    let plan = 'week_promo';
    if (amountTotal >= 13900) {
      plan = 'year';
    } else if (amountTotal >= 990) {
      plan = 'month';
    } else if (amountTotal >= 700) {
      plan = 'week';
    } else {
      plan = 'week_promo';
    }
    // Also check metadata as fallback
    if (session.metadata && session.metadata.plan) {
      plan = session.metadata.plan;
    }

    // Calculate expires_at based on plan
    const expiresAt = new Date(now);
    if (plan === 'year') {
      expiresAt.setDate(expiresAt.getDate() + 366);
    } else if (plan === 'month') {
      expiresAt.setDate(expiresAt.getDate() + 31);
    } else {
      expiresAt.setDate(expiresAt.getDate() + 7);
    }

    if (email) {

      // ============================================================
      // STEP 1: Create user in Supabase Auth
      // ============================================================
      let authUserId = null;
      try {
        const createRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
          method: 'POST',
          headers: {
            'apikey': SUPABASE_KEY,
            'Authorization': `Bearer ${SUPABASE_KEY}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            email: email,
            email_confirm: true
          })
        });
        const createData = await createRes.json();
        
        if (createData && createData.id) {
          authUserId = createData.id;
        } else {
          const profileRes = await fetch(`${SUPABASE_URL}/rest/v1/profiles?email=eq.${encodeURIComponent(email)}&select=id`, {
            method: 'GET',
            headers
          });
          const profiles = await profileRes.json();
          if (profiles && profiles.length > 0) {
            authUserId = profiles[0].id;
          }
        }
      } catch (e) {
        console.log('Auth user creation error:', e);
      }

      // ============================================================
      // STEP 2: Update or create email_leads
      // ============================================================
      try {
        const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/email_leads?email=eq.${encodeURIComponent(email)}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({
            stripe_customer_id: customerId,
            stripe_subscription_id: subscriptionId,
            plan: plan,
            paid_at: now.toISOString(),
            subscribed_at: now.toISOString(),
            updated_at: now.toISOString()
          })
        });
        const patchData = await patchRes.json();
        
        if (!patchData || patchData.length === 0) {
          await fetch(`${SUPABASE_URL}/rest/v1/email_leads`, {
            method: 'POST',
            headers: { ...headers, 'Prefer': 'return=minimal' },
            body: JSON.stringify({
              email: email,
              stripe_customer_id: customerId,
              stripe_subscription_id: subscriptionId,
              plan: plan,
              paid_at: now.toISOString(),
              subscribed_at: now.toISOString(),
              source: 'stripe_webhook'
            })
          });
        }
      } catch (e) {
        console.log('email_leads upsert error:', e);
      }

      // ============================================================
      // STEP 3: Update or create profile
      // ============================================================
      let userProfile = null;
      try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/profiles?email=eq.${encodeURIComponent(email)}&select=id,referred_by`, {
          method: 'GET',
          headers
        });
        const profiles = await res.json();
        if (profiles && profiles.length > 0) {
          userProfile = profiles[0];
        }
      } catch (e) {
        console.log('profile lookup error:', e);
      }

      if (userProfile) {
        try {
          await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${userProfile.id}`, {
            method: 'PATCH',
            headers,
            body: JSON.stringify({
              plan: plan,
              paid_at: now.toISOString(),
              stripe_customer_id: customerId,
              subscription_status: 'active',
              updated_at: now.toISOString()
            })
          });
        } catch (e) {
          console.log('profile update error:', e);
        }
      } else {
        // No profile found by email — need to create
        if (authUserId) {
          try {
            await new Promise(r => setTimeout(r, 1000));
            const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${authUserId}`, {
              method: 'PATCH',
              headers,
              body: JSON.stringify({
                plan: plan,
                paid_at: now.toISOString(),
                stripe_customer_id: customerId,
                subscription_status: 'active',
                updated_at: now.toISOString()
              })
            });
            const patchData = await patchRes.json();

            if (!patchData || patchData.length === 0) {
              await fetch(`${SUPABASE_URL}/rest/v1/profiles`, {
                method: 'POST',
                headers: { ...headers, 'Prefer': 'return=minimal' },
                body: JSON.stringify({
                  id: authUserId,
                  email: email,
                  plan: plan,
                  paid_at: now.toISOString(),
                  stripe_customer_id: customerId,
                  subscription_status: 'active',
                  referral_code: 'ns' + Math.random().toString(36).substr(2, 8),
                  updated_at: now.toISOString()
                })
              });
            }
            userProfile = { id: authUserId, referred_by: null };
          } catch (e) {
            console.log('profile create error:', e);
          }
        }
      }

      // ============================================================
      // STEP 4: Insert into subscriptions
      // ============================================================
      try {
        await fetch(`${SUPABASE_URL}/rest/v1/subscriptions`, {
          method: 'POST',
          headers: { ...headers, 'Prefer': 'return=minimal' },
          body: JSON.stringify({
            email: email,
            plan: plan,
            stripe_customer_id: customerId,
            stripe_subscription_id: subscriptionId,
            status: 'active',
            expires_at: expiresAt.toISOString(),
            created_at: now.toISOString()
          })
        });
      } catch (e) {
        console.log('subscriptions insert error:', e);
      }

      // ============================================================
      // STEP 5: REFERRAL BONUS
      // ============================================================
      if (userProfile && userProfile.referred_by) {
        const bonusDays = (plan === 'year') ? 10 : plan === 'month' ? 5 : 3;

        try {
          const refRes = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${userProfile.referred_by}&select=id,bonus_days,referral_count,bonus_cycle_used`, {
            method: 'GET',
            headers
          });
          const referrers = await refRes.json();

          if (referrers && referrers.length > 0) {
            const referrer = referrers[0];
            const currentBonus = referrer.bonus_days || 0;
            const currentCount = referrer.referral_count || 0;
            const cycleUsed = referrer.bonus_cycle_used || 0;
            const canAdd = Math.min(bonusDays, 30 - cycleUsed);

            if (canAdd > 0) {
              await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${userProfile.referred_by}`, {
                method: 'PATCH',
                headers,
                body: JSON.stringify({
                  bonus_days: currentBonus + canAdd,
                  referral_count: currentCount + 1,
                  bonus_cycle_used: cycleUsed + canAdd,
                  updated_at: now.toISOString()
                })
              });
            }
          }
        } catch (e) {
          console.log('referral bonus error:', e);
        }
      }
    }
  }

  // ============================================================
  // SUBSCRIPTION UPDATED (cancel scheduled, plan change, reactivation)
  // ============================================================
  if (event.type === 'customer.subscription.updated') {
    const subscription = event.data.object;
    const customerId = subscription.customer || '';

    if (customerId) {
      try {
        const updateData = {
          subscription_status: subscription.status,
          updated_at: new Date().toISOString()
        };

        // If cancel_at_period_end: user chose to cancel but still has access until end of period
        if (subscription.cancel_at_period_end) {
          updateData.cancels_at = new Date(subscription.current_period_end * 1000).toISOString();
        } else {
          updateData.cancels_at = null;
        }

        // Detect plan change by price. Legacy path: the app now sells one-time
        // payments, so subscription events rarely fire. Plan names kept
        // consistent with the checkout handler's vocabulary (year / month / week)
        // instead of the old yearly / full / base, which the app never used.
        if (subscription.items && subscription.items.data && subscription.items.data[0] && subscription.items.data[0].price) {
          const amount = subscription.items.data[0].price.unit_amount || 0;
          if (amount >= 9900) updateData.plan = 'year';
          else if (amount >= 990) updateData.plan = 'month';
          else if (amount > 0) updateData.plan = 'week';
        }

        await fetch(`${SUPABASE_URL}/rest/v1/profiles?stripe_customer_id=eq.${encodeURIComponent(customerId)}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify(updateData)
        });

        // Also update subscriptions table
        await fetch(`${SUPABASE_URL}/rest/v1/subscriptions?stripe_customer_id=eq.${encodeURIComponent(customerId)}&status=eq.active`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({
            status: subscription.status,
            updated_at: new Date().toISOString()
          })
        });
      } catch (e) {
        console.log('subscription updated error:', e);
      }
    }
  }

  // ============================================================
  // SUBSCRIPTION DELETED (cancelled or all retries failed)
  // ============================================================
  if (event.type === 'customer.subscription.deleted') {
    const subscription = event.data.object;
    const customerId = subscription.customer || '';

    if (customerId) {
      try {
        await fetch(`${SUPABASE_URL}/rest/v1/profiles?stripe_customer_id=eq.${encodeURIComponent(customerId)}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({
            subscription_status: 'cancelled',
            cancels_at: null,
            updated_at: new Date().toISOString()
          })
        });
        await fetch(`${SUPABASE_URL}/rest/v1/subscriptions?stripe_customer_id=eq.${encodeURIComponent(customerId)}&status=eq.active`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({
            status: 'cancelled'
          })
        });
      } catch (e) {
        console.log('subscription cancellation error:', e);
      }
    }
  }

  // ============================================================
  // PAYMENT FAILED (card expired, insufficient funds)
  // ============================================================
  if (event.type === 'invoice.payment_failed') {
    const invoice = event.data.object;
    const customerId = invoice.customer || '';

    if (customerId) {
      try {
        await fetch(`${SUPABASE_URL}/rest/v1/profiles?stripe_customer_id=eq.${encodeURIComponent(customerId)}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({
            subscription_status: 'past_due',
            updated_at: new Date().toISOString()
          })
        });
      } catch (e) {
        console.log('payment failed error:', e);
      }
    }
  }

  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
}
