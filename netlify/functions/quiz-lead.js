// Receives a Bid Readiness Quiz submission from a tender detail page and
// writes it into the Hawkeye CRM (Supabase) as a contact + logged activity.
//
// Runs server-side only. Uses the Supabase SERVICE ROLE key (never the
// anon key) so it can check for an existing contact by email before
// deciding whether to create a new one or just log against the existing
// one -- that lookup is why this has to be a function and can't be done
// straight from the browser with the public anon key.
//
// Also sends a best-effort email alert (via Resend) so a quiz completion
// gets noticed in real time instead of waiting for someone to check the
// CRM. The CRM write above is still the source of record; this is purely
// a notification on top -- its failure never fails the request.
//
// Required Netlify environment variables (Site settings -> Environment
// variables in the Netlify dashboard -- never commit these):
//   SUPABASE_URL              e.g. https://xxxxx.supabase.co
//   SUPABASE_SERVICE_ROLE_KEY the *service_role* key from Supabase's API
//                              settings, NOT the anon/public key.
//
// Also sends the lead themselves a personalised written breakdown (not
// just the on-page teaser) -- same RESEND_API_KEY, so nothing extra to
// configure for that half. Best-effort like the alert: a failure here
// never fails the request, since the CRM write already succeeded.
//
// Optional (both emails; skipped silently if RESEND_API_KEY is unset):
//   RESEND_API_KEY            from resend.com (free tier)
//   ALERT_EMAIL_TO            where YOUR alert should land, e.g. your inbox
//   RESEND_FROM               sender for the internal alert; defaults to
//                              Resend's sandbox address until a domain is
//                              verified in Resend
//   REPORT_FROM               sender for the lead's own report email,
//                              defaults to "Philip Pitt <onboarding@resend.dev>"
//                              -- update once a real domain is verified
//   REPLY_TO_EMAIL            where a lead's reply should land; defaults
//                              to ALERT_EMAIL_TO so replies reach a real
//                              inbox even before REPORT_FROM is a real domain

const QUESTIONS = {
  1: { text: "Delivered a similar contract before?", options: { 3: "Yes, multiple times", 2: "Once or twice", 0: "Not yet" } },
  2: { text: "Could you deliver within the timeframe?", options: { 3: "Yes, comfortably", 2: "It'd be tight", 0: "Unsure" } },
  3: { text: "Written a public-sector bid before?", options: { 3: "Yes, and won", 2: "Yes, not won yet", 0: "Never" } },
  4: { text: "Time to dedicate before the deadline?", options: { 3: "Plenty", 2: "Some, but tight", 0: "Very little" } },
};

async function sendLeadAlert(body) {
  const RESEND_API_KEY = process.env.RESEND_API_KEY;
  const ALERT_EMAIL_TO = process.env.ALERT_EMAIL_TO;
  if (!RESEND_API_KEY || !ALERT_EMAIL_TO) {
    console.warn("quiz-lead: skipping alert email -- RESEND_API_KEY or ALERT_EMAIL_TO not set");
    return;
  }

  const from = process.env.RESEND_FROM || "Hawkeye Alerts <onboarding@resend.dev>";
  const subject = `Quiz lead (${body.scoreTier || "?"}): ${body.tenderTitle || "a tender"}`;
  const text = [
    `${body.email} just completed the Bid Readiness Quiz.`,
    "",
    `Score: ${body.score ?? "?"}/12 (${body.scoreTier || "unknown"})`,
    `Recommended: ${body.recommendedService || "unknown"}`,
    body.sector ? `Sector: ${body.sector}` : null,
    body.value ? `Value: ${body.value}` : null,
    body.tenderUrl ? `Page: ${body.tenderUrl}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to: ALERT_EMAIL_TO, subject, text }),
    });
    if (!res.ok) {
      console.error("quiz-lead: alert email failed", res.status, await res.text());
    }
  } catch (err) {
    console.error("quiz-lead: alert email error", err);
  }
}

// Mirrors the SERVICES map in pipeline/generate_pages.py's quiz widget --
// kept in sync by hand, same as QUESTIONS above, since this is a handful
// of short entries rather than something worth sharing across Python/JS.
const SERVICES = {
  1: { name: "Bid Writing", why: "translating your real experience into evaluator-ready evidence" },
  2: { name: "Bid Management", why: "tracking every deadline and milestone so nothing slips" },
  3: { name: "Bid Writing", why: "writing the submission itself, so inexperience with public-sector bids isn't the blocker" },
  4: { name: "Bid Management", why: "running the process so it doesn't eat your week" },
};
const FALLBACK_SERVICE = { name: "Bid Writing", why: "making sure the submission actually matches what evaluators score" };

function escHtml(s) {
  return String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}

function tierCopy(tier, service, tenderTitle) {
  if (tier === "Strong") {
    return {
      offerTitle: "Worth a second read",
      breakdown: `Based on what you told us, you're in a strong position on ${tenderTitle}. The main thing worth tightening before you submit is ${service.why}, nothing more fundamental than that.`,
      offer: "Even a strong bid benefits from someone reading it cold before it goes in, since you already know what you meant and a reviewer doesn't. If you'd like me to read this one before you submit, just reply to this email and I'll make time this week.",
    };
  }
  if (tier === "Worth a Closer Look") {
    return {
      offerTitle: "Where I'd start",
      breakdown: `Nothing here rules you out of ${tenderTitle}, but ${service.why} is the gap most likely to cost marks if it's left unaddressed.`,
      offer: `${service.name} is what closes this gap, and it's usually quicker to fix than people expect going in. Reply to this email and I'll walk you through what that looks like for this specific tender.`,
    };
  }
  return {
    offerTitle: "A straight read before you commit time",
    breakdown: `The honest read on ${tenderTitle} is that ${service.why} is the real gap, not your fit for the work itself. That's exactly the kind of thing we help close, often faster than people expect.`,
    offer: "That's exactly the kind of gap I help close, usually faster than people expect going in. Reply to this email and I'll give you a straight answer on whether this one is realistically winnable for you, before you spend more time on it.",
  };
}

function factRow(label, value, isLast) {
  return (
    `<tr><td style="padding:9px 0;${isLast ? "" : "border-bottom:1px solid #d0e8ee;"}">` +
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>` +
        `<td style="width:150px;vertical-align:top;font-family:'Segoe UI',Arial,sans-serif;font-size:13px;font-weight:600;color:#1c3d4f">${escHtml(label)}</td>` +
        `<td style="vertical-align:top;font-family:'Segoe UI',Arial,sans-serif;font-size:13px;color:#4a6572">${escHtml(value)}</td>` +
      `</tr></table>` +
    `</td></tr>`
  );
}

function card(innerHtml, bg) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:18px"><tr><td style="background:${bg || "#ffffff"};border:1px solid #d0e8ee;border-radius:12px;padding:22px">${innerHtml}</td></tr></table>`;
}

function cardHeading(text) {
  return `<div style="font-family:'Source Serif 4',Georgia,'Times New Roman',serif;font-size:16px;font-weight:600;color:#1c3d4f;padding-bottom:12px;margin-bottom:14px;border-bottom:1px solid #d0e8ee">${escHtml(text)}</div>`;
}

// The full personalised report -- what the lead actually receives, not
// just an "unlocked" repeat of the free on-page teaser. See the reviewed
// mockup this was built from for why it's shaped this way (plain fact-row
// cards matching the real site, no pills/eyebrows/arrows, named sign-off).
function buildLeadReportHtml(body) {
  const tenderTitle = body.tenderTitle || "this tender";
  const service = SERVICES[body.weakestStep] || FALLBACK_SERVICE;
  const copy = tierCopy(body.scoreTier, service, tenderTitle);

  const deadlineValue = body.deadline
    ? typeof body.daysLeft === "number"
      ? `${body.deadline} (${body.daysLeft} day${body.daysLeft === 1 ? "" : "s"} left)`
      : body.deadline
    : null;

  const tenderRowsArr = [
    ["Tender", tenderTitle],
    ["Buyer", body.buyer],
    ["Sector", body.sector],
    ["Est. value", body.value],
    ["Deadline", deadlineValue],
  ].filter(([, v]) => v);
  const tenderRows = tenderRowsArr.map(([l, v], i) => factRow(l, v, i === tenderRowsArr.length - 1)).join("");

  const answers = Array.isArray(body.answers) ? body.answers : [];
  const answerRows = answers
    .map((a, i) => {
      const q = QUESTIONS[a.step];
      if (!q) return "";
      const label = q.options[a.points] ?? String(a.points);
      return factRow(q.text, label, i === answers.length - 1);
    })
    .join("");

  const scoreSplitLine = body.scoreSplit
    ? `<div style="font-family:'Segoe UI',Arial,sans-serif;font-size:12.5px;color:#4a6572;margin-top:10px;font-style:italic">This one is scored ${escHtml(body.scoreSplit)}, so that is where the marks actually are.</div>`
    : "";

  const replyTo = process.env.REPLY_TO_EMAIL || process.env.ALERT_EMAIL_TO || "hello@hawkeye-solutions.co.uk";

  const preheader =
    body.scoreTier === "Strong"
      ? `You scored ${body.score ?? "?"} out of 12 on ${tenderTitle}. Here is the one thing worth tightening.`
      : body.scoreTier === "Worth a Closer Look"
      ? `You scored ${body.score ?? "?"} out of 12 on ${tenderTitle}. Here is exactly what to fix first.`
      : `Your honest breakdown on ${tenderTitle}, plus where to start.`;

  const subject =
    body.scoreTier === "Strong"
      ? "Your Bid Readiness Score: Strong"
      : body.scoreTier === "Worth a Closer Look"
      ? "Your Bid Readiness Score: Worth a Closer Look"
      : "Your Bid Readiness Breakdown";

  const html =
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escHtml(preheader)}</div>` +
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" align="center" style="width:600px;max-width:100%">` +
      `<tr><td style="background:#1c3d4f;border-radius:12px 12px 0 0;padding:22px 28px">` +
        `<div style="font-family:'Source Serif 4',Georgia,'Times New Roman',serif;font-size:17px;font-weight:600;color:#ffffff">Hawkeye Solutions</div>` +
      `</td></tr>` +

      `<tr><td style="background:#ffffff;border:1px solid #d0e8ee;border-top:none;padding:24px 28px 4px">` +
        `<div style="font-family:'Source Serif 4',Georgia,'Times New Roman',serif;font-size:21px;font-weight:700;color:#0e4a57;line-height:1.3">Bid Readiness: ${escHtml(body.scoreTier || "Unknown")}</div>` +
        `<div style="font-family:'Segoe UI',Arial,sans-serif;font-size:13px;color:#4a6572;margin-top:3px">${escHtml(body.score ?? "?")} of 12 points</div>` +
      `</td></tr>` +

      `<tr><td style="background:#ffffff;border:1px solid #d0e8ee;border-top:none;border-bottom:none;padding:20px 28px 0">` +
        card(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${tenderRows}</table>`) +
      `</td></tr>` +

      `<tr><td style="background:#ffffff;border:1px solid #d0e8ee;border-top:none;border-bottom:none;padding:0 28px">` +
        card(cardHeading("What I'm seeing") +
          `<div style="font-family:'Segoe UI',Arial,sans-serif;font-size:13.5px;color:#1a2e35;line-height:1.65">${escHtml(copy.breakdown)}</div>` +
          scoreSplitLine
        ) +
      `</td></tr>` +

      `<tr><td style="background:#ffffff;border:1px solid #d0e8ee;border-top:none;border-bottom:none;padding:0 28px">` +
        card(cardHeading("How you answered") + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${answerRows}</table>`) +
      `</td></tr>` +

      `<tr><td style="background:#ffffff;border:1px solid #d0e8ee;border-top:none;border-bottom:none;padding:0 28px">` +
        card(
          cardHeading("What I'll bring to the call") +
            `<div style="font-family:'Segoe UI',Arial,sans-serif;font-size:13.5px;color:#1a2e35;line-height:1.65">Beyond your own answers, I also look at who has actually won contracts like this one before: how many suppliers, what size they tend to be, and whether this particular buyer favours a certain scale of company. That is the part that is hard to judge from the outside, so I will bring it into the conversation when we speak rather than guess at it here.</div>`,
          "#e8f4f7"
        ) +
      `</td></tr>` +

      `<tr><td style="background:#1c3d4f;border:1px solid #1c3d4f;border-radius:0 0 12px 12px;padding:24px 28px">` +
        `<div style="font-family:'Source Serif 4',Georgia,'Times New Roman',serif;font-size:17px;font-weight:600;color:#ffffff;margin-bottom:8px">${escHtml(copy.offerTitle)}</div>` +
        `<div style="font-family:'Segoe UI',Arial,sans-serif;font-size:13.5px;color:rgba(255,255,255,.88);line-height:1.6;margin-bottom:16px">${escHtml(copy.offer)}</div>` +
        `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="background:#ffffff;border-radius:8px"><a href="mailto:${escHtml(replyTo)}" style="display:block;padding:11px 20px;font-family:'Segoe UI',Arial,sans-serif;font-size:13px;font-weight:700;color:#0e4a57;text-decoration:none">Reply to this email</a></td></tr></table>` +
        `<div style="font-family:'Segoe UI',Arial,sans-serif;font-size:12.5px;color:rgba(255,255,255,.65);margin-top:18px">Philip Pitt, Bid Writing, Hawkeye Solutions</div>` +
      `</td></tr>` +

      `<tr><td style="padding:18px 6px 0">` +
        `<div style="font-family:'Segoe UI',Arial,sans-serif;font-size:11.5px;color:#5b7680;line-height:1.6">You are receiving this because you completed the Bid Readiness quiz for this tender on hawkeye-solutions.co.uk.${body.tenderUrl ? ` <a href="${escHtml(body.tenderUrl)}" style="color:#1a6b7c;font-weight:600">View this tender</a>` : ""}</div>` +
      `</td></tr>` +
    `</table>`;

  return { subject, html };
}

async function sendLeadReport(body) {
  const RESEND_API_KEY = process.env.RESEND_API_KEY;
  if (!RESEND_API_KEY) {
    console.warn("quiz-lead: skipping lead report email -- RESEND_API_KEY not set");
    return;
  }

  const from = process.env.REPORT_FROM || "Philip Pitt <onboarding@resend.dev>";
  const replyTo = process.env.REPLY_TO_EMAIL || process.env.ALERT_EMAIL_TO || undefined;
  const { subject, html } = buildLeadReportHtml(body);

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to: body.email, subject, html, reply_to: replyTo }),
    });
    if (!res.ok) {
      console.error("quiz-lead: lead report email failed", res.status, await res.text());
    }
  } catch (err) {
    console.error("quiz-lead: lead report email error", err);
  }
}

function isValidEmail(email) {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// The quiz deliberately never asks for a company name (extra fields hurt
// completion rate), but `contacts.company` is NOT NULL -- so derive a
// best-guess placeholder from the email domain instead of adding a field.
const PERSONAL_EMAIL_DOMAINS = new Set([
  "gmail.com", "yahoo.com", "yahoo.co.uk", "hotmail.com", "hotmail.co.uk",
  "outlook.com", "live.com", "icloud.com", "aol.com", "btinternet.com",
  "msn.com", "me.com",
]);

function guessCompanyFromEmail(email) {
  const domain = (email.split("@")[1] || "").toLowerCase();
  if (!domain || PERSONAL_EMAIL_DOMAINS.has(domain)) return "Unknown";
  const name = domain.split(".")[0];
  return name.charAt(0).toUpperCase() + name.slice(1);
}

// Same situation as company: no name field on the quiz, but
// contacts.contact_name is NOT NULL -- guess a readable name from the
// email's local part rather than storing a bare "Unknown".
function guessNameFromEmail(email) {
  const local = (email.split("@")[0] || "").replace(/[._-]+/g, " ").trim();
  if (!local) return "Unknown";
  return local
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function buildNote(body) {
  const lines = [];
  lines.push(`Bid Readiness Quiz -- ${body.tenderTitle || "a tender"}`);
  lines.push(`Score: ${body.score ?? "?"}/12 (${body.scoreTier || "unknown"})`);
  lines.push(`Recommended: ${body.recommendedService || "unknown"}`);
  lines.push("");
  if (Array.isArray(body.answers)) {
    body.answers.forEach((a) => {
      const q = QUESTIONS[a.step];
      if (!q) return;
      const label = q.options[a.points] ?? String(a.points);
      lines.push(`${q.text} -> ${label}`);
    });
    lines.push("");
  }
  if (body.sector) lines.push(`Sector: ${body.sector}`);
  if (body.value) lines.push(`Value: ${body.value}`);
  if (body.tenderUrl) lines.push(`Page: ${body.tenderUrl}`);
  return lines.join("\n");
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: "Method not allowed" };
  }

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SUPABASE_URL || !SERVICE_KEY) {
    console.error("quiz-lead: missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY env vars");
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: "server not configured" }) };
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return { statusCode: 400, body: JSON.stringify({ ok: false, error: "invalid JSON" }) };
  }

  // Honeypot -- a real visitor never fills this in
  if (body.botField) {
    return { statusCode: 200, body: JSON.stringify({ ok: true }) };
  }

  if (!isValidEmail(body.email)) {
    return { statusCode: 400, body: JSON.stringify({ ok: false, error: "invalid email" }) };
  }
  if (!body.tenderTitle || !body.tenderSlug) {
    return { statusCode: 400, body: JSON.stringify({ ok: false, error: "missing tender context" }) };
  }

  const email = String(body.email).trim().toLowerCase();
  const sbHeaders = {
    apikey: SERVICE_KEY,
    Authorization: `Bearer ${SERVICE_KEY}`,
    "Content-Type": "application/json",
  };

  try {
    // 1. Look for an existing contact by email so the same person filling
    //    the quiz on different tenders doesn't create duplicate contacts.
    const lookupRes = await fetch(
      `${SUPABASE_URL}/rest/v1/contacts?email=eq.${encodeURIComponent(email)}&select=id&limit=1`,
      { headers: sbHeaders }
    );
    if (!lookupRes.ok) throw new Error(`contact lookup failed: ${lookupRes.status} ${await lookupRes.text()}`);
    const existing = await lookupRes.json();

    let contactId;
    if (Array.isArray(existing) && existing.length > 0) {
      contactId = existing[0].id;
    } else {
      const rawValue = typeof body.rawValue === "number" ? body.rawValue : null;
      const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/contacts`, {
        method: "POST",
        headers: { ...sbHeaders, Prefer: "return=representation" },
        body: JSON.stringify([
          {
            email,
            contact_name: guessNameFromEmail(email),
            company: guessCompanyFromEmail(email),
            source: "Bid Readiness Quiz",
            stage: "New Lead",
            assigned_to: "You",
            tags: ["Quiz", body.scoreTier].filter(Boolean),
            estimated_value: rawValue,
            industry: body.sector || null,
            notes: `First contact via the Bid Readiness Quiz, on "${body.tenderTitle}".`,
          },
        ]),
      });
      if (!insertRes.ok) throw new Error(`contact insert failed: ${insertRes.status} ${await insertRes.text()}`);
      const inserted = await insertRes.json();
      contactId = inserted[0].id;
    }

    // 2. Log the quiz result as an activity so the context isn't lost,
    //    whether this was a brand-new contact or an existing one.
    const activityRes = await fetch(`${SUPABASE_URL}/rest/v1/activities`, {
      method: "POST",
      headers: sbHeaders,
      body: JSON.stringify([
        {
          contact_id: contactId,
          type: "Note",
          note: buildNote(body),
          date: new Date().toISOString().slice(0, 10),
          by: "Website Quiz",
        },
      ]),
    });
    if (!activityRes.ok) throw new Error(`activity insert failed: ${activityRes.status} ${await activityRes.text()}`);

    // Best-effort only -- the lead is already safely in the CRM above,
    // so an email hiccup here must never turn into a failed response.
    await Promise.all([sendLeadAlert(body), sendLeadReport(body)]);

    return { statusCode: 200, body: JSON.stringify({ ok: true }) };
  } catch (err) {
    console.error("quiz-lead error:", err);
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: "internal error" }) };
  }
};
