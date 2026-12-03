// Arabic OCR — Cloudflare Worker (100% Brevo-Free, Powered by ZiKMails)
// Serves: Android, iOS, Mac, Windows, Web
// Routes: Gemini LLM, Google Cloud Vision OCR, Paddle webhooks,
//         reCAPTCHA, iOS/Mac/Windows purchase analytics + sale notifications,
//         Android purchase verification (Google Play), ZiKMails customer & event tracking
//
// REQUIRED SECRET ON THIS WORKER:
//   ZIKMAILS_API_KEY = zm_live_arabicocr_... (from ZiKMails -> Arabic OCR -> Senders, DNS & Keys)
//   (You can safely delete the old BREVO_API_KEY secret.)

const ZIKMAILS_API_URL = "https://api.tryarabicocr.com";

export default {
  async fetch(req, env, ctx) {
    const headers = corsHeaders();
    if (req.method === "OPTIONS") return new Response(null, { headers });

    const url = new URL(req.url);

    // ── Health check ────────────────────────────────────────────
    if (req.method === "GET") {
      return new Response(JSON.stringify({
        status: "ok",
        message: "Worker operational (ZiKMails enabled)",
        path: url.pathname,
      }), { status: 200, headers });
    }

    // ── Paddle webhook (Windows / Web purchases) ────────────────
    if (url.pathname === "/paddle/webhook" && req.method === "POST") {
      return handlePaddleWebhook(req, env, headers, ctx);
    }

    // ── Route Signups to ZiKMails (keeps /sync-user-brevo alive so zero app updates needed) ──
    if ((url.pathname === "/sync-user-brevo" || url.pathname === "/sync-user") && req.method === "POST") {
      const token = req.headers.get("X-App-Token");
      if (token !== "ocr_app_2026_kanzati" && token !== env.WINDOWS_APP_TOKEN)
        return new Response("Unauthorized", { status: 403, headers });

      try {
        const body = await req.json();
        const { email, firstName, lastName, platform, uid } = body;

        if (!email || !email.includes("@")) {
          return new Response(JSON.stringify({ error: "Valid email is required" }), { status: 400, headers });
        }

        if (!env.ZIKMAILS_API_KEY) {
          return new Response(JSON.stringify({ error: "ZIKMAILS_API_KEY not configured" }), { status: 500, headers });
        }

        const cleanEmail = email.trim().toLowerCase();
        const signupDate = todayISO();

        const identifyRes = await zikmailsIdentify(env, {
          email: cleanEmail,
          firstName: firstName || "",
          lastName: lastName || "",
          uid,
          listSlugs: getListSlugsForPlatform(platform),
          tags: ["free", platform ? `platform:${platform.toLowerCase()}` : "platform:unknown"],
          attributes: {
            SIGNUP_PLATFORM: platform || "unknown",
            SIGNUP_DATE: signupDate,
            PLAN_TYPE: "free",
          },
        });

        if (!identifyRes?.ok) {
          return new Response(JSON.stringify({ error: "ZiKMails identify error", detail: identifyRes }), { status: 502, headers });
        }

        const eventRes = await zikmailsSendEvent(
          env,
          cleanEmail,
          "signup",
          { platform: platform || "unknown", signup_date: signupDate },
          { idempotencyKey: clampIdempotencyKey(`signup:${cleanEmail}`) }
        );

        return new Response(JSON.stringify({
          success: true,
          message: "User synced to ZiKMails",
          contactId: identifyRes.contactId,
          event: eventRes,
        }), { status: 200, headers });
      } catch (e) {
        return new Response(JSON.stringify({ error: `sync-user failed: ${e.message}` }), { status: 500, headers });
      }
    }

    // ── ZiKMails event debug (keeps /brevo/debug-event aliased) ─
    if ((url.pathname === "/zikmails/debug-event" || url.pathname === "/brevo/debug-event") && req.method === "POST") {
      const token = req.headers.get("X-App-Token");
      if (token !== "ocr_app_2026_kanzati" && token !== env.WINDOWS_APP_TOKEN)
        return new Response("Unauthorized", { status: 403, headers });
      try {
        const body = await req.json();
        const { email, event } = body;
        if (!env.ZIKMAILS_API_KEY) {
          return new Response(JSON.stringify({ error: "ZIKMAILS_API_KEY not set" }), { status: 500, headers });
        }
        const res = await zikmailsSendEvent(env, email || "", event || "test_event", { test: true });
        return new Response(JSON.stringify({ ok: true, zikmails: res }, null, 2), { status: 200, headers });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers });
      }
    }

    // ── Event tracking (all platforms — keeps /brevo/track alive!) ──
    if ((url.pathname === "/brevo/track" || url.pathname === "/events/track") && req.method === "POST") {
      return handleTrackEvent(req, env, headers);
    }

    // ── iOS / Mac / Windows Store purchase reporting ────────────
    if (
      (url.pathname === "/ios/purchase-event" || url.pathname === "/windows/purchase-event") &&
      req.method === "POST"
    ) {
      const token = req.headers.get("X-App-Token");
      if (token !== "ocr_app_2026_kanzati" && token !== env.WINDOWS_APP_TOKEN)
        return new Response("Unauthorized", { status: 403, headers });
      try {
        const body = await req.json();
        const { uid, productId, price, currency, platform, displayName, category } = body;
        if (!uid || !productId) {
          return new Response(JSON.stringify({ error: "missing uid or productId" }), { status: 400, headers });
        }

        const value   = parseFloat(price) || 0;
        const cur     = currency || "USD";
        const cat     = category || "unknown";
        const plat    = platform || (url.pathname.startsWith("/windows/") ? "windows" : "ios");
        const name    = displayName || productId;
        const isTrial = body.isTrial === true || (value === 0 && cat === "subscription");
        const txId    = body.transactionId || `${plat}_${uid}_${productId}_${Date.now()}`;

        if (isTrial) {
          await Promise.allSettled([
            sendTrialNotification(env, {
              platform: plat,
              product: name,
              productId,
              uid,
            }),
            zikmailsTrackEvent(
              env,
              uid,
              "trial_start",
              { TRIAL_PRODUCT: name, TRIAL_DATE: todayISO() },
              { idempotencyKey: clampIdempotencyKey(`trial:${plat}:${uid}:${productId}:${todayISO()}`) }
            ),
          ]);
        } else {
          const zikEvent = cat === "subscription" ? "subscription_activated" : "purchase";
          await Promise.allSettled([
            logGA4Purchase(env, uid, txId, value, cur, productId, name, cat),
            sendSaleNotification(env, {
              platform: plat,
              product: name,
              productId,
              category: cat,
              price: value,
              currency: cur,
              uid,
            }),
            zikmailsTrackEvent(
              env,
              uid,
              zikEvent,
              {
                LAST_PURCHASE_DATE: todayISO(),
                LAST_PURCHASE_PRODUCT: name,
                LAST_PURCHASE_AMOUNT: value,
                PURCHASE_PLATFORM: plat,
              },
              { idempotencyKey: clampIdempotencyKey(`${plat}:${zikEvent}:${txId}`) }
            ),
          ]);
        }

        return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
      } catch (e) {
        return new Response(JSON.stringify({ error: `purchase-event failed: ${e.message}` }), { status: 500, headers });
      }
    }

    // ── Android: Verify Purchase (subscription or consumable) ───
    if (url.pathname === "/verify-purchase" && req.method === "POST") {
      return handleAndroidVerifyPurchase(req, env, headers);
    }

    // ── Android: Check Subscription Status ──────────────────────
    if (url.pathname === "/check-subscription" && req.method === "POST") {
      return handleAndroidCheckSubscription(req, env, headers);
    }

    // ── Windows chat (Gemini) ───────────────────────────────────
    if (url.pathname === "/windows/chat") {
      const token = req.headers.get("X-App-Token");
      if (token !== env.WINDOWS_APP_TOKEN)
        return new Response("Unauthorized", { status: 403, headers });
      try {
        const body = await req.json();
        if (!body.messages)
          return new Response(JSON.stringify({ error: "missing messages" }), { status: 400, headers });
        const text = await geminiChat(body.messages, 8192, env.GEMINI_API_KEY);
        return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), { status: 200, headers });
      } catch (e) {
        return new Response(JSON.stringify({ error: `windows/chat failed: ${e.message}` }), { status: 500, headers });
      }
    }

    // ── Windows OCR (Google Cloud Vision) ───────────────────────
    if (url.pathname === "/windows/ocr") {
      const token = req.headers.get("X-App-Token");
      if (token !== env.WINDOWS_APP_TOKEN)
        return new Response("Unauthorized", { status: 403, headers });

      try {
        const body = await req.json();
        if (!body.image) {
          return new Response(JSON.stringify({ error: "missing image" }), { status: 400, headers });
        }

        const result = await ocrWithGCV(body.image, env.GCV_API_KEY);
        if (result.error) {
          return new Response(JSON.stringify(result), { status: 502, headers });
        }

        return new Response(JSON.stringify({ text: result.text }), { status: 200, headers });
      } catch (e) {
        return new Response(JSON.stringify({ error: `windows/ocr failed: ${e.message}` }), { status: 500, headers });
      }
    }

    // ── GCV proxy (iOS / Mac / Android) ─────────────────────────
    if (url.pathname === "/gcv") {
      const token = req.headers.get("X-App-Token");
      if (token !== "ocr_app_2026_kanzati")
        return new Response("Unauthorized", { status: 403, headers });
      try {
        const upstream = await fetch(`https://vision.googleapis.com/v1/images:annotate?key=${env.GCV_API_KEY}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: await req.text(),
        });
        const data = await upstream.json();
        return new Response(JSON.stringify(data), { status: upstream.status, headers });
      } catch (e) {
        return new Response(JSON.stringify({ error: `gcv failed: ${e.message}` }), { status: 500, headers });
      }
    }

    // ── Logged-in Chatbot Email Actions (ZiKMails transactional + automations) ──
    if (url.pathname === "/web/chat-email" && req.method === "POST") {
      return handleWebChatEmail(req, env, headers, ctx);
    }

    // ── Admin: Create Paddle discount code ──────────────────────
    if (url.pathname === "/admin/create-discount" && req.method === "POST") {
      return handleCreateDiscount(req, env, headers);
    }

    // ── Suggest subscription upgrade to page-pack buyers ────────
    if (url.pathname === "/suggest-upgrade" && req.method === "POST") {
      return handleSuggestUpgrade(req, env, headers);
    }

    // ── reCAPTCHA Enterprise assessment ─────────────────────────
    if (url.pathname === "/contact/recaptcha") {
      try {
        const body = await req.json();
        const { token, siteKey, projectId, action } = body;
        if (!token || !siteKey || !projectId || !action) {
          return new Response(JSON.stringify({ error: "missing required fields" }), { status: 400, headers });
        }
        const upstream = await fetch(
          `https://recaptchaenterprise.googleapis.com/v1/projects/${projectId}/assessments?key=${env.RECAPTCHA_API_KEY}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ event: { token, siteKey, expectedAction: action } }),
          }
        );
        const data = await upstream.json();
        if (!upstream.ok) {
          return new Response(JSON.stringify({ error: "reCAPTCHA API error", detail: data }), { status: upstream.status, headers });
        }
        return new Response(JSON.stringify(data), { status: 200, headers });
      } catch (e) {
        return new Response(JSON.stringify({ error: `recaptcha failed: ${e.message}` }), { status: 500, headers });
      }
    }

    // ── Default: Gemini-style (contents) or OpenAI-style (messages) ─
    {
      try {
        const body = await req.json();

        if (body.contents) {
          const token = req.headers.get("X-App-Token");
          if (token !== "ocr_app_2026_kanzati")
            return new Response("Unauthorized", { status: 403, headers });

          const allParts = body.contents.flatMap((c) => c.parts || []);
          const imageData = allParts.find((p) => p.inlineData);

          if (imageData) {
            let base64 = imageData.inlineData.data || "";
            if (base64.includes(",")) base64 = base64.split(",")[1];
            const gcvRes = await ocrWithGCV(base64, env.GCV_API_KEY);
            if (gcvRes.error)
              return new Response(JSON.stringify(gcvRes), { status: 502, headers });
            return new Response(JSON.stringify({
              candidates: [{ content: { parts: [{ text: gcvRes.text }], role: "model" } }],
            }), { status: 200, headers });
          }

          const messages = contentsToMessages(body.contents);
          return await callGroq(messages, body.generationConfig, env.GEMINI_API_KEY, "gemini", headers);
        }

        if (body.messages) {
          const imageUrl = extractImageFromMessages(body.messages);
          if (imageUrl) {
            let base64 = imageUrl;
            if (base64.includes(",")) base64 = base64.split(",")[1];
            const gcvRes = await ocrWithGCV(base64, env.GCV_API_KEY);
            if (gcvRes.error)
              return new Response(JSON.stringify(gcvRes), { status: 502, headers });
            return new Response(JSON.stringify({
              choices: [{ message: { content: gcvRes.text, role: "assistant" } }],
            }), { status: 200, headers });
          }
          return await callGroq(body.messages, null, env.GEMINI_API_KEY, "openai", headers);
        }

        return new Response(JSON.stringify({ error: "Invalid request: missing contents or messages" }), { status: 400, headers });
      } catch (e) {
        return new Response(JSON.stringify({ error: `Worker exception: ${e.message}` }), { status: 500, headers });
      }
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.all([
      syncNewUsersToZiKMails(env),
      zikmailsCheckInactiveUsers(env),
    ]));
  },
};

// ═══════════════════════════════════════════════════════════════════
// ZIKMAILS EVENT TRACKING — works across all platforms, no app changes
// ═══════════════════════════════════════════════════════════════════

function todayISO() {
  return new Date().toISOString().split("T")[0];
}

// ZiKMails trackEventSchema requires idempotencyKey length 4..128
function clampIdempotencyKey(key) {
  if (!key) return undefined;
  const clean = String(key).trim();
  if (clean.length < 4) return undefined;
  return clean.length <= 128 ? clean : clean.slice(0, 128);
}

function getListSlugsForPlatform(platform) {
  const normalized = (platform || "").trim().toLowerCase();
  if (normalized.startsWith("web")) return ["all-users", "web-users"];
  if (normalized.startsWith("ios")) return ["all-users", "ios-users"];
  if (normalized.startsWith("android")) return ["all-users", "android-users"];
  if (normalized.startsWith("mac")) return ["all-users", "mac-users"];
  if (normalized.startsWith("win")) return ["all-users", "windows-users"];
  return ["all-users"];
}

async function zikmailsIdentify(env, payload) {
  if (!env.ZIKMAILS_API_KEY || !payload?.email) return null;
  try {
    const res = await fetch(`${ZIKMAILS_API_URL}/v1/contacts/identify`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.ZIKMAILS_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: payload.email.trim().toLowerCase(),
        firstName: payload.firstName || undefined,
        lastName: payload.lastName || undefined,
        externalUserId: payload.uid || undefined,
        attributes: payload.attributes || {},
        tags: payload.tags || [],
        listSlugs: payload.listSlugs || [],
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      console.error(`[zikmails] identify failed (${res.status}):`, JSON.stringify(data));
      return { ok: false, status: res.status, data };
    }
    return data;
  } catch (e) {
    console.error(`[zikmails] identify error for ${payload.email}:`, e.message);
    return null;
  }
}

async function zikmailsSendEvent(env, email, eventName, properties = {}, options = {}) {
  if (!env.ZIKMAILS_API_KEY || !email) return null;
  try {
    const res = await fetch(`${ZIKMAILS_API_URL}/v1/events`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.ZIKMAILS_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: email.trim().toLowerCase(),
        eventName,
        idempotencyKey: clampIdempotencyKey(options.idempotencyKey),
        properties,
        contact: options.contact,
      }),
    });
    const data = await res.json().catch(() => null);
    console.log(`[zikmails-event] Sent ${eventName} for ${email} (${res.status})`);
    return data;
  } catch (e) {
    console.error(`[zikmails-event] Failed ${eventName} for ${email}:`, e.message);
    return null;
  }
}

async function zikmailsSendTransactional(env, payload) {
  if (!env.ZIKMAILS_API_KEY || !payload?.to) return { ok: false, error: "ZIKMAILS_API_KEY or recipient missing" };
  try {
    const res = await fetch(`${ZIKMAILS_API_URL}/v1/transactional/send`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.ZIKMAILS_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        to: payload.to.trim().toLowerCase(),
        templateSlug: payload.templateSlug,
        subject: payload.subject,
        variables: payload.variables || {},
        replyTo: payload.replyTo,
        idempotencyKey: clampIdempotencyKey(payload.idempotencyKey),
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      console.error(`[zikmails-tx] Failed (${res.status}):`, JSON.stringify(data));
      return { ok: false, status: res.status, data };
    }
    return { ok: true, ...data };
  } catch (e) {
    console.error(`[zikmails-tx] Error for ${payload.to}:`, e.message);
    return { ok: false, error: e.message };
  }
}

async function zikmailsTrackEvent(env, uid, eventType, extraAttributes = {}, options = {}) {
  if (!env.ZIKMAILS_API_KEY || !uid || uid === "guest") return;

  try {
    const accessToken = options.accessToken || await getFirestoreAccessToken(env);
    const userDoc = await firestoreGetUser(uid, accessToken);
    const email = userDoc?.fields?.email?.stringValue;
    if (!email) {
      console.warn(`[zikmails] No email found for uid ${uid}`);
      return;
    }

    const attributes = { ...extraAttributes };

    switch (eventType) {
      case "scan_complete": {
        attributes.LAST_SCAN_DATE = todayISO();
        const currentScans = parseInt(userDoc?.fields?.totalScans?.integerValue || "0", 10);
        attributes.TOTAL_SCANS = currentScans + 1;
        const balance = parseInt(userDoc?.fields?.ocrPagesBalance?.integerValue || "0", 10);
        const plan = userDoc?.fields?.plan?.stringValue || "free";
        attributes.PAGES_BALANCE = balance;
        attributes.PLAN_TYPE = plan;
        const totalPurchased = parseInt(userDoc?.fields?.ocrPagesTotal?.integerValue || "0", 10);
        if (plan !== "pro" && totalPurchased > 0 && balance < 5 && balance >= 0) {
          attributes.LOW_BALANCE = true;
        }
        break;
      }

      case "login":
        attributes.LAST_LOGIN_DATE = todayISO();
        break;

      case "purchase":
        attributes.LOW_BALANCE = false;
        break;

      case "subscription_activated":
        attributes.PLAN_TYPE = "pro";
        attributes.LOW_BALANCE = false;
        attributes.FREE_LIMIT_HIT = false;
        break;

      case "subscription_canceled":
        attributes.PLAN_TYPE = "free";
        break;

      case "free_limit_hit":
        attributes.FREE_LIMIT_HIT = true;
        break;

      case "low_balance":
        attributes.LOW_BALANCE = true;
        break;

      case "trial_start":
        break;
    }

    // Default idempotency keys for events that should not spam users
    let idempotencyKey = options.idempotencyKey;
    if (!idempotencyKey && eventType === "low_balance") {
      idempotencyKey = `low_balance:${uid}:${todayISO()}`;
    } else if (!idempotencyKey && eventType === "free_limit_hit") {
      idempotencyKey = `free_limit_hit:${uid}`;
    }

    const automationEvents = [
      "purchase",
      "subscription_activated",
      "free_limit_hit",
      "low_balance",
      "scan_complete",
      "trial_start",
    ];

    if (automationEvents.includes(eventType)) {
      // ZiKMails POST /v1/events upserts contact attributes automatically (1 roundtrip instead of 2)
      await zikmailsSendEvent(env, email, eventType, attributes, {
        idempotencyKey,
        contact: { attributes },
      });
    } else {
      await zikmailsIdentify(env, { email, uid, attributes });
    }

    if (attributes.LOW_BALANCE === true && eventType === "scan_complete") {
      await zikmailsSendEvent(
        env,
        email,
        "low_balance",
        { balance: attributes.PAGES_BALANCE, plan: attributes.PLAN_TYPE },
        { idempotencyKey: `low_balance:${uid}:${todayISO()}` }
      );
    }

    console.log(`[zikmails] Tracked ${eventType} for ${email}`);
  } catch (e) {
    console.error(`[zikmails] Track event failed for ${uid}:`, e.message);
  }
}

async function handleTrackEvent(req, env, headers) {
  const token = req.headers.get("X-App-Token");
  if (token !== "ocr_app_2026_kanzati" && token !== env.WINDOWS_APP_TOKEN)
    return new Response("Unauthorized", { status: 403, headers });

  if (!env.ZIKMAILS_API_KEY) {
    return new Response(JSON.stringify({ error: "ZIKMAILS_API_KEY not configured" }), { status: 500, headers });
  }

  let body;
  try { body = await req.json(); } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers });
  }

  const { uid, event, email, attributes } = body;
  if (!event) {
    return new Response(JSON.stringify({ error: "event is required" }), { status: 400, headers });
  }

  if (email && !uid) {
    const mergedAttrs = {
      ...(attributes || {}),
      ...(event === "scan_complete" ? { LAST_SCAN_DATE: todayISO() } : {}),
      ...(event === "login" ? { LAST_LOGIN_DATE: todayISO() } : {}),
      ...(event === "free_limit_hit" ? { FREE_LIMIT_HIT: true } : {}),
      ...(event === "low_balance" ? { LOW_BALANCE: true } : {}),
    };
    const eventRes = await zikmailsSendEvent(env, email, event, mergedAttrs, {
      contact: { attributes: mergedAttrs },
      idempotencyKey:
        event === "low_balance"
          ? `low_balance:${email}:${todayISO()}`
          : event === "free_limit_hit"
            ? `free_limit_hit:${email}`
            : undefined,
    });
    return new Response(JSON.stringify({ ok: true, zikmails: eventRes }), { status: 200, headers });
  }

  if (!uid) {
    return new Response(JSON.stringify({ error: "uid or email is required" }), { status: 400, headers });
  }

  await zikmailsTrackEvent(env, uid, event, attributes || {});
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
}

// ═══════════════════════════════════════════════════════════════════
// ZIKMAILS CRON JOBS — 15-min new signup sync & 14d/30d inactivity
// ═══════════════════════════════════════════════════════════════════

async function syncNewUsersToZiKMails(env) {
  if (!env.ZIKMAILS_API_KEY) {
    console.warn("[zikmails-cron] ZIKMAILS_API_KEY not configured");
    return;
  }

  let accessToken;
  try {
    accessToken = await getFirestoreAccessToken(env);
  } catch (e) {
    console.error("[zikmails-cron] Failed to get Firestore token:", e.message);
    return;
  }

  const queryUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents:runQuery`;
  const cutoffIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();

  const res = await fetch(queryUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: "users" }],
        where: {
          fieldFilter: {
            field: { fieldPath: "createdAt" },
            op: "GREATER_THAN_OR_EQUAL",
            value: { timestampValue: cutoffIso },
          },
        },
        limit: 50,
      },
    }),
  });

  if (!res.ok) {
    console.error("[zikmails-cron] Firestore query failed:", res.status, await res.text());
    return;
  }

  const rows = await res.json();
  let syncedCount = 0;

  for (const row of rows) {
    const doc = row.document;
    if (!doc || !doc.fields) continue;
    if (doc.fields.zikmailsSynced?.booleanValue === true) continue;

    const email = (doc.fields.email?.stringValue || "").trim().toLowerCase();
    if (!email || !email.includes("@")) continue;

    const rawFirst = (doc.fields.firstName?.stringValue || "").trim();
    const rawLast = (doc.fields.lastName?.stringValue || "").trim();
    const fullName = (doc.fields.displayName?.stringValue || doc.fields.name?.stringValue || "").trim();
    const [splitFirst = "", ...splitRest] = fullName ? fullName.split(/\s+/) : ["", ""];

    const firstName = rawFirst || splitFirst;
    const lastName = rawLast || splitRest.join(" ");
    const platform =
      doc.fields.platform?.stringValue ||
      doc.fields.signupPlatform?.stringValue ||
      doc.fields.source?.stringValue ||
      "unknown";
    const uid = doc.name.split("/").pop();

    const ok = await zikmailsIdentify(env, {
      email,
      firstName,
      lastName,
      uid,
      listSlugs: getListSlugsForPlatform(platform),
      tags: [doc.fields.plan?.stringValue || "free", `platform:${platform.toLowerCase()}`],
      attributes: {
        SIGNUP_PLATFORM: platform,
        SIGNUP_DATE: todayISO(),
        PLAN_TYPE: doc.fields.plan?.stringValue || "free",
      },
    });

    if (ok?.ok) {
      await firestorePatchUser(
        uid,
        {
          zikmailsSynced: { booleanValue: true },
          zikmailsSyncedAt: { stringValue: new Date().toISOString() },
        },
        accessToken
      );
      syncedCount++;
      await zikmailsSendEvent(
        env,
        email,
        "signup",
        { platform, signup_date: todayISO() },
        { idempotencyKey: clampIdempotencyKey(`signup:${email}`) }
      );
      console.log(`[zikmails-cron] Synced ${email} (${uid}) from ${platform}`);
    }
  }

  console.log(`[zikmails-cron] Run complete. Synced ${syncedCount} new contact(s).`);
}

async function zikmailsCheckInactiveUsers(env) {
  if (!env.ZIKMAILS_API_KEY) return;

  try {
    const accessToken = await getFirestoreAccessToken(env);
    const now = Date.now();
    const days14ago = new Date(now - 14 * 24 * 60 * 60 * 1000).toISOString();
    const days30ago = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();

    const queryUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents:runQuery`;

    const res = await fetch(queryUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: "users" }],
          where: {
            fieldFilter: {
              field: { fieldPath: "lastScanDate" },
              op: "LESS_THAN",
              value: { stringValue: days14ago },
            },
          },
          limit: 100,
        },
      }),
    });

    if (!res.ok) {
      console.warn("[zikmails-cron-inactive] Query failed:", res.status);
      return;
    }

    const rows = await res.json();
    let count14 = 0, count30 = 0;

    for (const row of rows) {
      const doc = row.document;
      if (!doc || !doc.fields) continue;

      const email = (doc.fields.email?.stringValue || "").trim().toLowerCase();
      if (!email || !email.includes("@")) continue;

      const lastScan = doc.fields.lastScanDate?.stringValue || "";
      if (!lastScan) continue;

      const lastScanTime = new Date(lastScan).getTime();
      const uid = doc.name.split("/").pop();

      const is14 = lastScanTime < new Date(days14ago).getTime();
      const is30 = lastScanTime < new Date(days30ago).getTime();

      if (is30 && doc.fields.zikmailsInactive30Notified?.booleanValue !== true) {
        await firestorePatchUser(uid, {
          zikmailsInactive30Notified: { booleanValue: true },
          zikmailsInactive14Notified: { booleanValue: true },
        }, accessToken);
        await zikmailsSendEvent(
          env,
          email,
          "inactive_30d",
          { last_scan: lastScan },
          {
            idempotencyKey: clampIdempotencyKey(`inactive30:${uid}:${lastScan.slice(0, 10)}`),
            contact: { attributes: { INACTIVE_30D: true, INACTIVE_14D: true } },
          }
        );
        count30++;
      } else if (is14 && doc.fields.zikmailsInactive14Notified?.booleanValue !== true) {
        await firestorePatchUser(uid, {
          zikmailsInactive14Notified: { booleanValue: true },
        }, accessToken);
        await zikmailsSendEvent(
          env,
          email,
          "inactive_14d",
          { last_scan: lastScan },
          {
            idempotencyKey: clampIdempotencyKey(`inactive14:${uid}:${lastScan.slice(0, 10)}`),
            contact: { attributes: { INACTIVE_14D: true } },
          }
        );
        count14++;
      }
    }

    if (count14 + count30 > 0) {
      console.log(`[zikmails-cron] Inactive: 14d=${count14}, 30d=${count30}`);
    }
  } catch (e) {
    console.error("[zikmails-cron-inactive] Error:", e.message);
  }
}

// ═══════════════════════════════════════════════════════════════════
// Android Purchase Verification (Google Play)
// ═══════════════════════════════════════════════════════════════════

const ANDROID_PACKAGE = "com.kanzati.arabicocr";
const ANDROID_PAGES_PER_PRODUCT = {
  p_100: 100,
  pages_1000: 1000,
};

async function extractFirebaseUid(req, env) {
  const auth = req.headers.get("Authorization");
  if (!auth || !auth.startsWith("Bearer ")) throw new Error("Missing Authorization header");
  const idToken = auth.slice(7);
  return await verifyFirebaseToken(idToken, FIREBASE_PROJECT);
}

async function handleAndroidVerifyPurchase(req, env, headers) {
  try {
    const uid = await extractFirebaseUid(req, env);
    const body = await req.json();
    const { purchaseToken, productId } = body;

    if (!purchaseToken || !productId) {
      return new Response(JSON.stringify({ error: "missing purchaseToken or productId" }), { status: 400, headers });
    }

    const accessToken = await getGoogleAccessToken(
      env,
      "https://www.googleapis.com/auth/androidpublisher https://www.googleapis.com/auth/datastore"
    );

    const CONSUMABLE_MAP = {
      p_100: { pages: 100, price: 4.99 },
      pages_500: { pages: 500, price: 12.99 },
      pages_1000: { pages: 1000, price: 19.99 },
      pages_10000: { pages: 10000, price: 99.99 },
    };

    const SUBSCRIPTION_MAP = {
      monthlysb: { name: "Pro Monthly Subscription", plan: "monthly", price: 9.99 },
      yearlysb: { name: "Pro Yearly Subscription", plan: "yearly", price: 49.99 },
    };

    const subInfo = SUBSCRIPTION_MAP[productId];
    const tokenSuffix = String(purchaseToken).slice(-24);

    if (subInfo) {
      const sub = await playVerifySubscription(ANDROID_PACKAGE, productId, purchaseToken, accessToken);
      const isActive = sub.subscriptionState === "SUBSCRIPTION_STATE_ACTIVE"
        || sub.subscriptionState === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD";

      let expiryMs = 0;
      if (sub.lineItems && sub.lineItems.length > 0) {
        const expiry = sub.lineItems[0].expiryTime;
        if (expiry) expiryMs = new Date(expiry).getTime();
      }

      await firestorePatchUser(uid, {
        isProUser: { booleanValue: isActive },
        plan: { stringValue: isActive ? "pro" : "free" },
        subscriptionStatus: { stringValue: isActive ? "active" : sub.subscriptionState },
        subscriptionPlan: { stringValue: subInfo.plan },
        subscriptionId: { stringValue: productId },
        subscriptionExpiry: { integerValue: String(expiryMs) },
        purchaseToken: { stringValue: purchaseToken },
        lastVerified: { integerValue: String(Date.now()) },
      }, accessToken);

      if (isActive) {
        await Promise.allSettled([
          sendSaleNotification(env, {
            platform: "android",
            product: subInfo.name,
            productId,
            category: "subscription",
            price: subInfo.price,
            currency: "USD",
            uid,
          }),
          zikmailsTrackEvent(
            env,
            uid,
            "subscription_activated",
            {
              LAST_PURCHASE_DATE: todayISO(),
              LAST_PURCHASE_PRODUCT: subInfo.name,
              LAST_PURCHASE_AMOUNT: subInfo.price,
              PURCHASE_PLATFORM: "android",
            },
            {
              accessToken,
              idempotencyKey: clampIdempotencyKey(`android:sub:${uid}:${productId}:${tokenSuffix}`),
            }
          ),
        ]);
      }

      return new Response(JSON.stringify({
        valid: true,
        isActive,
        expiryTime: expiryMs,
        subscriptionState: sub.subscriptionState,
      }), { status: 200, headers });

    } else {
      const consumable = CONSUMABLE_MAP[productId] || { pages: ANDROID_PAGES_PER_PRODUCT[productId] || 0, price: 0 };
      const pagesToAdd = consumable.pages;

      if (pagesToAdd === 0) {
        return new Response(JSON.stringify({ valid: false, error: `Unknown product ID: ${productId}` }), { status: 400, headers });
      }

      const purchase = await playVerifyProduct(ANDROID_PACKAGE, productId, purchaseToken, accessToken);

      if (purchase.purchaseState !== 0) {
        return new Response(JSON.stringify({ valid: false, error: "Purchase not completed", purchaseState: purchase.purchaseState }), { status: 400, headers });
      }

      const userDoc = await firestoreGetUser(uid, accessToken);
      const currentBalance = userDoc?.fields?.ocrPagesBalance?.integerValue
        ? parseInt(userDoc.fields.ocrPagesBalance.integerValue, 10) : 0;
      const currentTotal = userDoc?.fields?.ocrPagesTotal?.integerValue
        ? parseInt(userDoc.fields.ocrPagesTotal.integerValue, 10) : 0;

      await firestorePatchUser(uid, {
        ocrPagesBalance: { integerValue: String(currentBalance + pagesToAdd) },
        ocrPagesTotal: { integerValue: String(currentTotal + pagesToAdd) },
        lastPurchase: { stringValue: new Date().toISOString() },
        lastPurchaseSource: { stringValue: "google_play" },
      }, accessToken);

      await playAcknowledgeProduct(ANDROID_PACKAGE, productId, purchaseToken, accessToken);

      await Promise.allSettled([
        sendSaleNotification(env, {
          platform: "android",
          product: `${pagesToAdd} Pages Pack`,
          productId,
          category: "pages",
          price: consumable.price,
          currency: "USD",
          uid,
        }),
        zikmailsTrackEvent(
          env,
          uid,
          "purchase",
          {
            LAST_PURCHASE_DATE: todayISO(),
            LAST_PURCHASE_PRODUCT: `${pagesToAdd} Pages Pack`,
            LAST_PURCHASE_AMOUNT: consumable.price,
            PURCHASE_PLATFORM: "android",
          },
          {
            accessToken,
            idempotencyKey: clampIdempotencyKey(`android:purchase:${uid}:${productId}:${tokenSuffix}`),
          }
        ),
      ]);

      return new Response(JSON.stringify({
        valid: true,
        pagesAdded: pagesToAdd,
        newBalance: currentBalance + pagesToAdd,
      }), { status: 200, headers });
    }
  } catch (e) {
    return new Response(JSON.stringify({ error: `verify-purchase failed: ${e.message}` }), { status: 500, headers });
  }
}

async function handleAndroidCheckSubscription(req, env, headers) {
  try {
    const uid = await extractFirebaseUid(req, env);
    const body = await req.json();
    const { purchaseToken, productId } = body;
    if (!purchaseToken || !productId) {
      return new Response(JSON.stringify({ error: "missing purchaseToken or productId" }), { status: 400, headers });
    }

    const accessToken = await getGoogleAccessToken(env, "https://www.googleapis.com/auth/androidpublisher https://www.googleapis.com/auth/datastore");
    const sub = await playVerifySubscription(ANDROID_PACKAGE, productId, purchaseToken, accessToken);

    const isActive = sub.subscriptionState === "SUBSCRIPTION_STATE_ACTIVE"
      || sub.subscriptionState === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD";

    let expiryMs = 0;
    if (sub.lineItems && sub.lineItems.length > 0) {
      const expiry = sub.lineItems[0].expiryTime;
      if (expiry) expiryMs = new Date(expiry).getTime();
    }

    await firestorePatchUser(uid, {
      isProUser: { booleanValue: isActive },
      plan: { stringValue: isActive ? "pro" : "free" },
      subscriptionStatus: { stringValue: isActive ? "active" : sub.subscriptionState },
      subscriptionExpiry: { integerValue: String(expiryMs) },
      lastVerified: { integerValue: String(Date.now()) },
    }, accessToken);

    return new Response(JSON.stringify({
      valid: true,
      isActive,
      expiryTime: expiryMs,
      subscriptionState: sub.subscriptionState,
    }), { status: 200, headers });
  } catch (e) {
    return new Response(JSON.stringify({ error: `check-subscription failed: ${e.message}` }), { status: 500, headers });
  }
}

async function playVerifySubscription(packageName, subscriptionId, token, accessToken) {
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${packageName}/purchases/subscriptionsv2/tokens/${token}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new Error(`Play subscriptionsv2 error ${res.status}: ${await res.text()}`);
  return await res.json();
}

async function playVerifyProduct(packageName, productId, token, accessToken) {
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${packageName}/purchases/products/${productId}/tokens/${token}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new Error(`Play products error ${res.status}: ${await res.text()}`);
  return await res.json();
}

async function playAcknowledgeProduct(packageName, productId, token, accessToken) {
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${packageName}/purchases/products/${productId}/tokens/${token}:acknowledge`;
  await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
}

// ── Firebase Auth (verify ID token) ─────────────────────────────

let _googleJwkCache = null;
let _googleJwkExpiry = 0;

async function getGooglePublicKey(kid) {
  if (_googleJwkCache && Date.now() < _googleJwkExpiry) {
    const cached = _googleJwkCache[kid];
    if (cached) return cached;
  }

  const res = await fetch(
    "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"
  );
  if (!res.ok) throw new Error(`Failed to fetch Google JWKs: ${res.status}`);
  const { keys } = await res.json();

  const keyMap = {};
  for (const jwk of keys) {
    keyMap[jwk.kid] = await crypto.subtle.importKey(
      "jwk", jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false, ["verify"]
    );
  }
  _googleJwkCache = keyMap;
  _googleJwkExpiry = Date.now() + 3600_000;

  if (!keyMap[kid]) throw new Error(`Unknown signing key: ${kid}`);
  return keyMap[kid];
}

async function verifyFirebaseTokenPayload(idToken, projectId) {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("Invalid token format");

  const header  = JSON.parse(atob(parts[0].replace(/-/g, "+").replace(/_/g, "/")));
  const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));

  if (payload.aud !== projectId) throw new Error("Token audience mismatch");
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error("Token issuer mismatch");
  const now = Math.floor(Date.now() / 1000);
  if (payload.exp < now) throw new Error("Token expired");
  if (!payload.sub || !payload.user_id) throw new Error("Missing subject");

  const key = await getGooglePublicKey(header.kid);

  const sigBuf  = Uint8Array.from(atob(parts[2].replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const dataBuf = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const valid   = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sigBuf, dataBuf);
  if (!valid) throw new Error("Invalid signature");

  return {
    uid: payload.user_id || payload.sub,
    email: (payload.email || "").trim().toLowerCase() || null,
    name: (payload.name || "").trim(),
  };
}

async function verifyFirebaseToken(idToken, projectId) {
  const user = await verifyFirebaseTokenPayload(idToken, projectId);
  return user.uid;
}

async function handleWebChatEmail(req, env, headers, ctx) {
  if (!env.ZIKMAILS_API_KEY) {
    return new Response(JSON.stringify({ error: "ZIKMAILS_API_KEY not configured" }), { status: 500, headers });
  }

  const authHeader = req.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    return new Response(JSON.stringify({ error: "Sign in required" }), { status: 401, headers });
  }

  let fbUser;
  try {
    fbUser = await verifyFirebaseTokenPayload(authHeader.slice(7), FIREBASE_PROJECT);
  } catch (e) {
    return new Response(JSON.stringify({ error: `Invalid auth token: ${e.message}` }), { status: 401, headers });
  }

  let body;
  try { body = await req.json(); } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers });
  }

  const action = String(body.action || "").trim();
  if (!["ocr_export", "promo_code", "support"].includes(action)) {
    return new Response(JSON.stringify({ error: "Unsupported action" }), { status: 400, headers });
  }

  try {
    // Look up verified user profile from Firestore (falls back to verified Firebase JWT email)
    let email = fbUser.email;
    let firstName = fbUser.name ? fbUser.name.split(/\s+/)[0] : "";
    let plan = "free";
    try {
      const accessToken = await getFirestoreAccessToken(env);
      const userDoc = await firestoreGetUser(fbUser.uid, accessToken);
      if (userDoc?.fields) {
        email = (userDoc.fields.email?.stringValue || email || "").trim().toLowerCase();
        const fsFirst = (userDoc.fields.firstName?.stringValue || "").trim();
        const fsDisplay = (userDoc.fields.displayName?.stringValue || userDoc.fields.name?.stringValue || "").trim();
        firstName = fsFirst || (fsDisplay ? fsDisplay.split(/\s+/)[0] : firstName);
        plan = userDoc.fields.plan?.stringValue || "free";
      }
    } catch (e) {
      console.warn(`[chat-email] Firestore lookup warning for ${fbUser.uid}:`, e.message);
    }

    if (!email || !email.includes("@")) {
      return new Response(JSON.stringify({ error: "No verified email found on your account" }), { status: 400, headers });
    }

    const minuteBucket = Math.floor(Date.now() / 60000);

    if (action === "ocr_export") {
      const content = String(body.content || "").trim().slice(0, 30000);
      if (!content) {
        return new Response(JSON.stringify({ error: "No text content to email" }), { status: 400, headers });
      }
      const docTitle = String(body.docTitle || "Your Arabic OCR Extracted Text").trim().slice(0, 140);

      const txRes = await zikmailsSendTransactional(env, {
        to: email,
        templateSlug: "chat-ocr-export",
        variables: { firstName: firstName || "there", docTitle, content },
        idempotencyKey: `chat_ocr_tx:${fbUser.uid}:${minuteBucket}:${content.length}`,
      });

      if (!txRes.ok) {
        return new Response(JSON.stringify({ error: "Failed to send email", detail: txRes }), { status: 502, headers });
      }

      // Enroll in 24h follow-up automation (ZiKMails exits/skips Pro users automatically)
      const enroll = zikmailsSendEvent(
        env,
        email,
        "chat_ocr_emailed",
        { docTitle, plan, chars: content.length },
        {
          idempotencyKey: `chat_ocr_emailed:${fbUser.uid}:${todayISO()}`,
          contact: { firstName: firstName || undefined, attributes: { PLAN_TYPE: plan } },
        }
      );
      if (ctx?.waitUntil) ctx.waitUntil(enroll); else await enroll;

      return new Response(JSON.stringify({ ok: true, action, email }), { status: 200, headers });
    }

    if (action === "promo_code") {
      const evRes = await zikmailsSendEvent(
        env,
        email,
        "chat_promo_requested",
        { promo_code: "GS7ROCLMYB", plan },
        {
          idempotencyKey: `chat_promo:${fbUser.uid}`,
          contact: { firstName: firstName || undefined, attributes: { PLAN_TYPE: plan } },
        }
      );
      if (!evRes?.ok) {
        return new Response(JSON.stringify({ error: "Failed to trigger promo email", detail: evRes }), { status: 502, headers });
      }
      return new Response(JSON.stringify({ ok: true, action, email, enrolled: evRes.enrolledAutomations ?? 0 }), { status: 200, headers });
    }

    if (action === "support") {
      const summary = String(body.summary || "").trim().slice(0, 4000);
      if (!summary) {
        return new Response(JSON.stringify({ error: "Please include a short message for support" }), { status: 400, headers });
      }
      const page = String(body.page || "unknown").slice(0, 120);

      const discordMsg = [
        `🛟 New Support Request (Chatbot)`,
        `User: ${fbUser.uid}`,
        `Email: ${email}`,
        `Plan: ${plan}`,
        `Page: ${page}`,
        `Time: ${new Date().toISOString()}`,
        `---`,
        summary.slice(0, 1400),
      ].join("\n");

      const [txRes] = await Promise.all([
        zikmailsSendTransactional(env, {
          to: email,
          templateSlug: "chat-support-received",
          variables: { firstName: firstName || "there", summary },
          replyTo: "support@arabic-ocr.com",
          idempotencyKey: `chat_support:${fbUser.uid}:${minuteBucket}`,
        }),
        postToDiscordWebhook(env, discordMsg),
      ]);

      if (!txRes.ok) {
        return new Response(JSON.stringify({ error: "Support alert sent, but confirmation email failed", detail: txRes }), { status: 502, headers });
      }
      return new Response(JSON.stringify({ ok: true, action, email }), { status: 200, headers });
    }
  } catch (e) {
    return new Response(JSON.stringify({ error: `chat-email failed: ${e.message}` }), { status: 500, headers });
  }
}

// ═══════════════════════════════════════════════════════════════════
// Paddle Webhook (Fast 200 ACK via ctx.waitUntil + Atomic Idempotency)
// ═══════════════════════════════════════════════════════════════════

const PAGES_PRICES = {
  "pri_01kzkf3facgaxhht2t856vts11": 100,
  "pri_01kxqmfvpbe73srtt97bvsafer": 1000,
};

const SUBSCRIPTION_PRICES = {
  "pri_01m1kg1q6x5tvajs5xap2ms0xe": "monthly",
  "pri_01kg5bx13n3m7ts4e47fz7xm62": "monthly",
  "pri_01kg5by6qyxm19wb79rhrjmgt8": "yearly",
};

const FIREBASE_PROJECT   = "arabic-ocr-a89ec";
const GA4_MEASUREMENT_ID = "G-YJ3SGJZ4BH";

async function handlePaddleWebhook(req, env, headers, ctx) {
  const rawBody   = await req.text();
  const signature = req.headers.get("paddle-signature");

  if (!signature || !env.PADDLE_WEBHOOK_SECRET) {
    return new Response(JSON.stringify({ error: "Missing signature or secret" }), { status: 401, headers });
  }
  const isValid = await verifyPaddleSignature(rawBody, signature, env.PADDLE_WEBHOOK_SECRET);
  if (!isValid) {
    return new Response(JSON.stringify({ error: "Invalid signature" }), { status: 401, headers });
  }

  let event;
  try { event = JSON.parse(rawBody); } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers });
  }

  // Acknowledge Paddle immediately (< 50ms) so Paddle's strict 5-second timeout never triggers retries.
  const work = processPaddleEvent(event, env);
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(work);
  } else {
    await work;
  }

  return new Response(JSON.stringify({ received: true, event_id: event.event_id || null }), { status: 200, headers });
}

async function processPaddleEvent(event, env) {
  const eventType = event.event_type;
  const eventId   = event.event_id || null;
  const data      = event.data || {};
  console.log(`Paddle webhook: ${eventType}`, JSON.stringify({ event_id: eventId, id: data?.id, custom_data: data?.custom_data }));

  try {
    const accessToken = await getFirestoreAccessToken(env);

    // Atomic idempotency guard: prevent duplicate processing on Paddle retries.
    // For transaction.completed, key on transaction ID so a transaction can NEVER double-credit or double-notify.
    const dedupKey = eventType === "transaction.completed" && data?.id
      ? `txn_${data.id}`
      : eventId
        ? `evt_${eventId}`
        : data?.id
          ? `${eventType}_${data.id}`
          : null;

    if (dedupKey) {
      const claimed = await firestoreClaimPaddleEvent(dedupKey, eventType, data?.id || "", accessToken);
      if (!claimed) {
        console.log(`[paddle] Duplicate webhook skipped: ${dedupKey} (${eventType})`);
        return;
      }
    }

    switch (eventType) {
      case "transaction.completed": {
        const uid     = data.custom_data?.uid;
        const isGuest = !uid || uid === "guest";
        const email   = data.customer?.email || "unknown";
        const items   = data.items || [];

        for (const item of items) {
          const priceId = item.price?.id || item.price_id;
          const pages   = PAGES_PRICES[priceId];
          const subPlan = SUBSCRIPTION_PRICES[priceId];

          if (pages) {
            const amount = parseFloat(data.details?.totals?.total ?? (pages === 100 ? 499 : 1999)) / 100;
            if (!isGuest) {
              await firestoreIncrementPages(uid, pages, accessToken);
              console.log(`Credited ${pages} pages to user ${uid}`);
            }

            const tasks = [
              sendSaleNotification(env, {
                platform: "web", product: `${pages} Pages Pack`, productId: priceId,
                category: "pages", price: amount, currency: data.currency_code || "USD",
                uid: isGuest ? `guest (${email})` : uid,
              }),
            ];

            const purchaseKey = clampIdempotencyKey(`paddle:purchase:${data.id || eventId || Date.now()}`);
            if (!isGuest) {
              tasks.push(
                zikmailsTrackEvent(
                  env,
                  uid,
                  "purchase",
                  {
                    LAST_PURCHASE_DATE: todayISO(),
                    LAST_PURCHASE_PRODUCT: `${pages} Pages Pack`,
                    LAST_PURCHASE_AMOUNT: amount,
                    PURCHASE_PLATFORM: "web",
                  },
                  { accessToken, idempotencyKey: purchaseKey }
                )
              );
            } else if (email && email !== "unknown") {
              const guestAttrs = {
                LAST_PURCHASE_DATE: todayISO(),
                LAST_PURCHASE_PRODUCT: `${pages} Pages Pack`,
                LAST_PURCHASE_AMOUNT: amount,
                PURCHASE_PLATFORM: "web",
                LOW_BALANCE: false,
              };
              tasks.push(
                zikmailsSendEvent(
                  env,
                  email,
                  "purchase",
                  { product: `${pages} Pages Pack`, amount, platform: "web" },
                  { idempotencyKey: purchaseKey, contact: { attributes: guestAttrs } }
                )
              );
            }

            await Promise.allSettled(tasks);
          } else if (subPlan) {
            const amount = parseFloat(data.details?.totals?.total ?? (subPlan === "yearly" ? 4999 : 999)) / 100;
            if (!isGuest) {
              await firestoreSetPro(uid, subPlan, accessToken);
              console.log(`Set Pro (${subPlan}) for user ${uid}`);
            }

            const tasks = [
              sendSaleNotification(env, {
                platform: "web", product: `Pro ${subPlan} Subscription`, productId: priceId,
                category: "subscription", price: amount, currency: data.currency_code || "USD",
                uid: isGuest ? `guest (${email})` : uid,
              }),
            ];

            // Share the exact same idempotencyKey across transaction.completed, subscription.created,
            // and subscription.activated so ZiKMails sends only 1 Pro Welcome email per subscription.
            const subKey = clampIdempotencyKey(`paddle:sub_activated:${data.subscription_id || data.id || eventId}`);
            if (!isGuest) {
              tasks.push(
                zikmailsTrackEvent(
                  env,
                  uid,
                  "subscription_activated",
                  {
                    LAST_PURCHASE_DATE: todayISO(),
                    LAST_PURCHASE_PRODUCT: `Pro ${subPlan} Subscription`,
                    LAST_PURCHASE_AMOUNT: amount,
                    PURCHASE_PLATFORM: "web",
                  },
                  { accessToken, idempotencyKey: subKey }
                )
              );
            } else if (email && email !== "unknown") {
              const guestAttrs = {
                LAST_PURCHASE_DATE: todayISO(),
                LAST_PURCHASE_PRODUCT: `Pro ${subPlan} Subscription`,
                LAST_PURCHASE_AMOUNT: amount,
                PLAN_TYPE: "pro",
                PURCHASE_PLATFORM: "web",
              };
              tasks.push(
                zikmailsSendEvent(
                  env,
                  email,
                  "subscription_activated",
                  { product: `Pro ${subPlan} Subscription`, amount, platform: "web" },
                  { idempotencyKey: subKey, contact: { attributes: guestAttrs } }
                )
              );
            }

            await Promise.allSettled(tasks);
          }
        }
        break;
      }

      case "subscription.activated":
      case "subscription.created": {
        const uid = data.custom_data?.uid;
        if (!uid || uid === "guest") break;
        const priceId = data.items?.[0]?.price?.id;
        const plan    = SUBSCRIPTION_PRICES[priceId] || "monthly";
        await firestoreSetPro(uid, plan, accessToken);
        await zikmailsTrackEvent(
          env,
          uid,
          "subscription_activated",
          { PLAN_TYPE: "pro" },
          {
            accessToken,
            idempotencyKey: clampIdempotencyKey(`paddle:sub_activated:${data.id || eventId}`),
          }
        );
        break;
      }

      case "subscription.updated": {
        const uid = data.custom_data?.uid;
        if (!uid || uid === "guest") break;
        const status = data.status;
        if (status === "active") {
          const priceId = data.items?.[0]?.price?.id;
          const plan    = SUBSCRIPTION_PRICES[priceId] || "monthly";
          await firestoreSetPro(uid, plan, accessToken);
        } else if (status === "canceled" || status === "past_due") {
          await firestoreRemovePro(uid, status, accessToken);
          await zikmailsTrackEvent(env, uid, "subscription_canceled", { PLAN_TYPE: "free" }, { accessToken });
        }
        break;
      }

      case "subscription.canceled": {
        const uid = data.custom_data?.uid;
        if (!uid || uid === "guest") break;
        await firestoreRemovePro(uid, "canceled", accessToken);
        await zikmailsTrackEvent(env, uid, "subscription_canceled", { PLAN_TYPE: "free" }, { accessToken });
        break;
      }

      default:
        console.log(`Unhandled Paddle event: ${eventType}`);
    }
  } catch (e) {
    console.error(`Webhook processing error: ${e.message}`);
  }
}

// ═══════════════════════════════════════════════════════════════════
// Paddle Signature Verification
// ═══════════════════════════════════════════════════════════════════

async function verifyPaddleSignature(rawBody, signatureHeader, secret) {
  try {
    const parts = {};
    for (const part of signatureHeader.split(";")) {
      const [key, val] = part.split("=");
      parts[key] = val;
    }
    const ts = parts.ts;
    const h1 = parts.h1;
    if (!ts || !h1) return false;

    const age = Math.abs(Date.now() / 1000 - parseInt(ts, 10));
    if (age > 300) return false;

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const signed   = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}:${rawBody}`));
    const computed = Array.from(new Uint8Array(signed)).map((b) => b.toString(16).padStart(2, "0")).join("");

    if (computed.length !== h1.length) return false;
    let diff = 0;
    for (let i = 0; i < computed.length; i++) {
      diff |= computed.charCodeAt(i) ^ h1.charCodeAt(i);
    }
    return diff === 0;
  } catch (e) {
    console.error("Signature verification error:", e.message);
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════════
// GA4 Analytics
// ═══════════════════════════════════════════════════════════════════

async function logGA4Purchase(env, uid, transactionId, value, currency, itemId, itemName, itemCategory, countryCode) {
  if (!env.GA4_API_SECRET) return;
  try {
    const params = {
      transaction_id: transactionId,
      value,
      currency,
      source: "worker",
      items: [{
        item_id: itemId,
        item_name: itemName,
        item_category: itemCategory,
        price: value,
        quantity: 1,
      }],
    };
    if (countryCode) params.country = countryCode;

    await fetch(
      `https://www.google-analytics.com/mp/collect?measurement_id=${GA4_MEASUREMENT_ID}&api_secret=${env.GA4_API_SECRET}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: uid,
          user_id: uid,
          user_properties: countryCode ? { country: { value: countryCode } } : undefined,
          events: [{ name: "purchase", params }],
        }),
      }
    );
  } catch (e) {
    console.error(`GA4 event failed: ${e.message}`);
  }
}

// ═══════════════════════════════════════════════════════════════════
// Sales Notifications (Telegram + Discord webhook)
// ═══════════════════════════════════════════════════════════════════

async function postToDiscordWebhook(env, message) {
  if (!env.SALES_WEBHOOK_URL) return;
  try {
    const webhookUrl = new URL(env.SALES_WEBHOOK_URL);
    if (
      !["discord.com", "discordapp.com"].includes(webhookUrl.hostname) ||
      !webhookUrl.pathname.includes("/api/webhooks/")
    ) return;

    const res = await fetch(webhookUrl.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: message }),
    });
    if (!res.ok) {
      console.error(`[sales-webhook] Discord rejected message: HTTP ${res.status}`);
    }
  } catch (e) {
    console.error(`[sales-webhook] Discord request failed: ${e.message}`);
  }
}

async function sendSaleNotification(env, sale) {
  const emoji = sale.category === "subscription" ? "\u{1F451}" : "\u{1F4C4}";
  const message = [
    `${emoji} New Sale!`,
    `Platform: ${sale.platform}`,
    `Product: ${sale.product} (${sale.productId})`,
    `Type: ${sale.category}`,
    `Amount: ${sale.price} ${sale.currency}`,
    `User: ${sale.uid}`,
    `Time: ${new Date().toISOString()}`,
  ].join("\n");

  const tasks = [postToDiscordWebhook(env, message)];
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    tasks.push(
      fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: message }),
      }).catch((e) => console.error(`Telegram notification failed: ${e.message}`))
    );
  }
  await Promise.allSettled(tasks);
}

async function sendTrialNotification(env, sale) {
  const message = [
    `🎯 New Trial Started!`,
    `Platform: ${sale.platform}`,
    `Product: ${sale.product} (${sale.productId})`,
    `User: ${sale.uid}`,
    `Time: ${new Date().toISOString()}`,
    `→ 3-day free trial — 10 trial scans`,
  ].join("\n");

  const tasks = [postToDiscordWebhook(env, message)];
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    tasks.push(
      fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: message }),
      }).catch((e) => console.error(`Telegram trial notification failed: ${e.message}`))
    );
  }
  await Promise.allSettled(tasks);
}

// ═══════════════════════════════════════════════════════════════════
// Google OAuth2 (Service Account)
// ═══════════════════════════════════════════════════════════════════

let _cachedToken = null;
let _cachedTokenExpiry = 0;
let _cachedTokenScope = "";

async function getGoogleAccessToken(env, scope) {
  const email = env.GCP_SERVICE_ACCOUNT_EMAIL;
  const privateKey = env.GCP_PRIVATE_KEY;

  if (!email || !privateKey) {
    throw new Error("Missing GCP_SERVICE_ACCOUNT_EMAIL or GCP_PRIVATE_KEY");
  }

  if (
    _cachedToken &&
    _cachedTokenScope === scope &&
    Date.now() < _cachedTokenExpiry - 60000
  ) {
    return _cachedToken;
  }

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: env.GCP_PRIVATE_KEY_ID };
  const payload = {
    iss: email,
    scope,
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  };

  const pemContents = privateKey
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s/g, "");

  const binaryKey = Uint8Array.from(atob(pemContents), (c) => c.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    binaryKey.buffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const toSign = base64url(JSON.stringify(header)) + "." + base64url(JSON.stringify(payload));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", cryptoKey, new TextEncoder().encode(toSign));
  const jwt = toSign + "." + base64urlBuffer(sig);

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });

  if (!tokenRes.ok) {
    const err = await tokenRes.text();
    throw new Error(`Google OAuth failed: ${tokenRes.status} ${err}`);
  }

  const tokenData = await tokenRes.json();
  _cachedToken = tokenData.access_token;
  _cachedTokenExpiry = Date.now() + (tokenData.expires_in || 3600) * 1000;
  _cachedTokenScope = scope;
  return _cachedToken;
}

async function getFirestoreAccessToken(env) {
  return getGoogleAccessToken(env, "https://www.googleapis.com/auth/datastore");
}

function base64url(str) {
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64urlBuffer(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ═══════════════════════════════════════════════════════════════════
// Firestore REST Helpers
// ═══════════════════════════════════════════════════════════════════

const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents`;

/**
 * Atomically claim a Paddle webhook event/transaction ID in Firestore.
 * Returns true if newly claimed, false if already processed (HTTP 409 ALREADY_EXISTS).
 */
async function firestoreClaimPaddleEvent(docId, eventType, resourceId, accessToken) {
  const safeId = String(docId).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
  const res = await fetch(`${FIRESTORE_BASE}/paddle_events?documentId=${encodeURIComponent(safeId)}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      fields: {
        eventType: { stringValue: String(eventType || "") },
        resourceId: { stringValue: String(resourceId || "") },
        processedAt: { stringValue: new Date().toISOString() },
      },
    }),
  });
  if (res.status === 409) return false;
  if (!res.ok) {
    const err = await res.text();
    console.error(`[paddle] Firestore idempotency claim failed (${res.status}):`, err);
    // Do not block legitimate fulfillment on transient claim write failure
    return true;
  }
  return true;
}

async function firestoreGetUser(uid, accessToken) {
  const res = await fetch(`${FIRESTORE_BASE}/users/${uid}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore GET failed: ${res.status}`);
  return await res.json();
}

async function firestorePatchUser(uid, fields, accessToken) {
  const fieldPaths = Object.keys(fields).map((k) => `updateMask.fieldPaths=${k}`).join("&");
  const res = await fetch(`${FIRESTORE_BASE}/users/${uid}?${fieldPaths}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Firestore PATCH failed: ${res.status} ${err}`);
  }
  return await res.json();
}

async function firestoreIncrementPages(uid, pages, accessToken) {
  const existing       = await firestoreGetUser(uid, accessToken);
  const currentBalance = existing?.fields?.ocrPagesBalance?.integerValue ? parseInt(existing.fields.ocrPagesBalance.integerValue, 10) : 0;
  const currentTotal   = existing?.fields?.ocrPagesTotal?.integerValue   ? parseInt(existing.fields.ocrPagesTotal.integerValue, 10)   : 0;

  await firestorePatchUser(uid, {
    ocrPagesBalance:    { integerValue: String(currentBalance + pages) },
    ocrPagesTotal:      { integerValue: String(currentTotal + pages) },
    lastPurchase:       { stringValue: new Date().toISOString() },
    lastPurchaseSource: { stringValue: "paddle_webhook" },
  }, accessToken);
}

async function firestoreSetPro(uid, plan, accessToken) {
  const existing = await firestoreGetUser(uid, accessToken);
  const fields   = {
    plan:          { stringValue: "pro" },
    planSource:    { stringValue: "paddle" },
    planUpdatedAt: { stringValue: new Date().toISOString() },
  };
  const currentPlan = existing?.fields?.plan?.stringValue;
  if (currentPlan !== "pro") {
    fields.proSince = { stringValue: new Date().toISOString() };
  }
  await firestorePatchUser(uid, fields, accessToken);
}

async function firestoreRemovePro(uid, reason, accessToken) {
  await firestorePatchUser(uid, {
    plan:           { stringValue: "free" },
    planSource:     { stringValue: "paddle" },
    planUpdatedAt:  { stringValue: new Date().toISOString() },
    proEndedAt:     { stringValue: new Date().toISOString() },
    proEndedReason: { stringValue: reason },
  }, accessToken);
}

// ═══════════════════════════════════════════════════════════════════
// Paddle: Create Discount Code & Suggest Upgrade
// ═══════════════════════════════════════════════════════════════════

async function handleCreateDiscount(req, env, headers) {
  const adminToken = req.headers.get("X-Admin-Token");
  if (!adminToken || !env.ADMIN_TOKEN || adminToken !== env.ADMIN_TOKEN) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 403, headers });
  }

  let body;
  try { body = await req.json(); } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers });
  }

  const code    = (body.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const percent = parseInt(body.percent ?? 0, 10);
  const maxUses = Math.max(1, parseInt(body.max_uses ?? 100, 10));
  const expires = body.expires_at ?? null;

  if (!code) return new Response(JSON.stringify({ error: '"code" is required' }), { status: 400, headers });
  if (percent < 1 || percent > 99) return new Response(JSON.stringify({ error: '"percent" must be 1–99' }), { status: 400, headers });
  if (expires && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(expires)) {
    return new Response(JSON.stringify({ error: '"expires_at" must be ISO 8601 UTC' }), { status: 400, headers });
  }

  const payload = { description: code, type: "percentage", amount: String(percent), code, usage_limit: maxUses };
  if (body.recurring_intervals != null) payload.maximum_recurring_intervals = parseInt(body.recurring_intervals, 10);
  if (expires) payload.expires_at = expires;

  const res = await fetch("https://api.paddle.com/discounts", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.PADDLE_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const data = await res.json();
  return new Response(JSON.stringify(data), { status: res.status, headers });
}

const PAGE_PACK_PRICE_IDS = new Set([
  "pri_01kzkf3facgaxhht2t856vts11",
  "pri_01kxqmfvpbe73srtt97bvsafer",
]);

const PRO_PRICE_IDS = new Set([
  "pri_01kg5bx13n3m7ts4e47fz7xm62",
  "pri_01m1kg1q6x5tvajs5xap2ms0xe",
  "pri_01kg5by6qyxm19wb79rhrjmgt8",
]);

async function handleSuggestUpgrade(req, env, headers) {
  if (!env.PADDLE_API_KEY) {
    return new Response(JSON.stringify({ error: "PADDLE_API_KEY not configured" }), { status: 500, headers });
  }

  let body;
  try { body = await req.json(); } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers });
  }

  const email = (body.email || "").trim().toLowerCase();
  if (!email || !email.includes("@")) {
    return new Response(JSON.stringify({ error: "email is required" }), { status: 400, headers });
  }

  const customerRes = await paddleGet(`/customers?search=${encodeURIComponent(email)}`, env.PADDLE_API_KEY);
  if (!customerRes?.data?.length) {
    return new Response(JSON.stringify({ suggest: false, reason: "no_customer" }), { status: 200, headers });
  }
  const customerId = customerRes.data[0].id;

  const subRes = await paddleGet(`/subscriptions?customer_id=${customerId}&status=active`, env.PADDLE_API_KEY);
  for (const sub of subRes?.data ?? []) {
    for (const item of sub.items ?? []) {
      if (PRO_PRICE_IDS.has(item.price?.id)) {
        return new Response(JSON.stringify({ suggest: false, reason: "already_pro" }), { status: 200, headers });
      }
    }
  }

  const txnRes = await paddleGet(
    `/transactions?customer_id=${customerId}&status=completed&per_page=50&order_by=created_at[DESC]`,
    env.PADDLE_API_KEY
  );

  let packCount  = 0;
  let totalSpent = 0;
  for (const txn of txnRes?.data ?? []) {
    for (const item of txn.items ?? []) {
      if (PAGE_PACK_PRICE_IDS.has(item.price?.id)) {
        packCount++;
        totalSpent += parseInt(txn.details?.totals?.total ?? "0", 10);
        break;
      }
    }
  }

  if (packCount < 2) {
    return new Response(JSON.stringify({ suggest: false, reason: "not_enough_purchases", pack_count: packCount }), { status: 200, headers });
  }

  const totalUSD = totalSpent / 100;
  const suggestedPlan = totalUSD >= 30 ? "yearly" : "monthly";
  const suggestedPriceId = suggestedPlan === "yearly"
    ? "pri_01kg5by6qyxm19wb79rhrjmgt8"
    : "pri_01m1kg1q6x5tvajs5xap2ms0xe";

  return new Response(JSON.stringify({
    suggest: true,
    pack_count: packCount,
    total_spent_usd: totalUSD.toFixed(2),
    suggested_plan: suggestedPlan,
    suggested_price_id: suggestedPriceId,
    message: `You've bought ${packCount} page packs ($${totalUSD.toFixed(2)} total). A Pro subscription gives unlimited scans for less.`,
  }), { status: 200, headers });
}

async function paddleGet(endpoint, apiKey) {
  const res = await fetch(`https://api.paddle.com${endpoint}`, {
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
  });
  if (!res.ok) return null;
  return await res.json();
}

// ═══════════════════════════════════════════════════════════════════
// Google Cloud Vision OCR & Gemini LLM
// ═══════════════════════════════════════════════════════════════════

async function ocrWithGCV(base64, apiKey) {
  try {
    const upstream = await fetch(`https://vision.googleapis.com/v1/images:annotate?key=${apiKey}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requests: [{
          image: { content: base64 },
          features: [
            { type: "DOCUMENT_TEXT_DETECTION", maxResults: 1 },
            { type: "LOGO_DETECTION", maxResults: 10 },
          ],
        }],
      }),
    });
    const data = await upstream.json();
    if (!upstream.ok) return { error: "GCV error", detail: data };
    const text = data?.responses?.[0]?.fullTextAnnotation?.text ?? "";
    return { text };
  } catch (e) {
    return { error: `GCV exception: ${e.message}` };
  }
}

function openaiToGemini(messages) {
  let systemInstruction;
  const contents = [];
  for (const msg of messages) {
    if (msg.role === "system") {
      systemInstruction = { parts: [{ text: String(msg.content || "") }] };
      continue;
    }
    const role = msg.role === "assistant" ? "model" : "user";
    const text = typeof msg.content === "string"
      ? msg.content
      : (msg.content || []).map(p => p.text || "").join("");
    if (contents.length > 0 && contents[contents.length - 1].role === role) {
      contents[contents.length - 1].parts[0].text += "\n" + text;
    } else {
      contents.push({ role, parts: [{ text }] });
    }
  }
  return { systemInstruction, contents };
}

async function geminiChat(messages, maxTokens, apiKey) {
  const { systemInstruction, contents } = openaiToGemini(messages);
  const reqBody = {
    contents,
    generationConfig: { temperature: 1, maxOutputTokens: maxTokens },
  };
  if (systemInstruction) reqBody.systemInstruction = systemInstruction;

  const upstream = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(reqBody) }
  );
  const data = await upstream.json();
  if (!upstream.ok) {
    const detail = data?.error?.message || JSON.stringify(data);
    throw new Error(`Gemini: ${detail}`);
  }
  return (data?.candidates?.[0]?.content?.parts?.[0]?.text ?? "").replace(/\*\*/g, "");
}

async function callGroq(messages, generationConfig, apiKey, responseFormat, headers) {
  try {
    const text = await geminiChat(messages, 8192, apiKey);
    if (responseFormat === "gemini") {
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text }], role: "model" } }],
      }), { status: 200, headers });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: text, role: "assistant" } }],
    }), { status: 200, headers });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message }), { status: 502, headers });
  }
}

function extractImageFromMessages(messages) {
  for (const msg of messages) {
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === "image_url" && block.image_url?.url) {
          return block.image_url.url;
        }
      }
    }
  }
  return null;
}

function contentsToMessages(contents) {
  return contents.map((c) => ({
    role: c.role === "model" ? "assistant" : "user",
    content: (c.parts || []).map((p) => p.text || "").join(""),
  }));
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, X-App-Token, Authorization",
    "Content-Type": "application/json",
  };
}
