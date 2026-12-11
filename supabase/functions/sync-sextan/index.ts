// sync-sextan — Synchronisation horaire des prestations CONFIRMÉES Sextan -> GreenLoop.
// Lancée par pg_cron (header x-sync-key vérifié en base). Lit l'API REST Sextan
// (POST /api/events/search, clé SEXTAN_API_KEY) puis applique tout en une transaction
// via la fonction SQL public.sync_sextan_apply (création des clients manquants, upsert
// des prestations, retrait des non-confirmées, nettoyage des clients exclus).
// verify_jwt = false : authentification par clé partagée stockée dans Vault.

const URL_ = Deno.env.get("SUPABASE_URL") || "";
const SR = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const SX_BASE = (Deno.env.get("SEXTAN_BASE") || "https://briffe.sextan.catering").replace(/\/+$/, "");
const SX_KEY = Deno.env.get("SEXTAN_API_KEY") || "";
const srH = { apikey: SR, Authorization: `Bearer ${SR}`, "content-type": "application/json" };

const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

async function rpc(fn: string, args: Record<string, unknown>) {
  const r = await fetch(`${URL_}/rest/v1/rpc/${fn}`, { method: "POST", headers: srH, body: JSON.stringify(args) });
  const t = await r.text();
  let d: unknown = null; try { d = t ? JSON.parse(t) : null; } catch { d = t; }
  if (!r.ok) throw new Error(`${fn}: ${String((d as Record<string, unknown>)?.message || t).slice(0, 300)}`);
  return d;
}
async function logError(msg: string, lus: number | null) {
  await fetch(`${URL_}/rest/v1/sync_runs`, {
    method: "POST", headers: { ...srH, Prefer: "return=minimal" },
    body: JSON.stringify({ ok: false, evenements_lus: lus, erreur: msg.slice(0, 1000) }),
  }).catch(() => null);
}

const parisDate = (offsetDays: number) => {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
};

async function sextanSearch(body: Record<string, unknown>) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 25000);
  try {
    const r = await fetch(`${SX_BASE}/api/events/search`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "X-API-Key": SX_KEY, Authorization: `Bearer ${SX_KEY}` },
      body: JSON.stringify(body), signal: ctrl.signal,
    });
    const txt = await r.text();
    let j: Record<string, unknown> | null = null; try { j = JSON.parse(txt); } catch { /* */ }
    if (!r.ok || !j) throw new Error(`Sextan HTTP ${r.status} : ${txt.slice(0, 200)}`);
    if (j.success === false) throw new Error(`Sextan : ${String(j.error || j.message || txt).slice(0, 200)}`);
    return j;
  } finally { clearTimeout(t); }
}

Deno.serve(async (req) => {
  let lus: number | null = null;
  try {
    const key = req.headers.get("x-sync-key") || "";
    const ok = await rpc("sync_key_ok", { k: key });
    if (ok !== true) return json({ error: "Non autorisé" }, 401);
    if (!SX_KEY) { await logError("Secret SEXTAN_API_KEY absent", null); return json({ error: "SEXTAN_API_KEY absent" }, 500); }

    const dfrom = parisDate(-3), dto = parisDate(120);
    // Lecture paginée des réceptions CONFIRMÉES
    const all: Record<string, unknown>[] = [];
    for (let offset = 0; offset < 5000; offset += 100) {
      const j = await sextanSearch({ from: dfrom, to: dto, status: "CONFIRME", limit: 100, offset });
      const data = (j.data as Record<string, unknown>[]) || [];
      all.push(...data);
      if (data.length < 100) break;
    }
    lus = all.length;

    const events = all
      .filter((e) => String(e.status || "CONFIRME").toUpperCase() === "CONFIRME")
      .map((e) => {
        const p = (e.project || {}) as Record<string, unknown>;
        const c = (p.client || {}) as Record<string, unknown>;
        const from = e.delivery_time_from as string | null, to = e.delivery_time_to as string | null;
        return {
          event_id: e.id,
          name: e.name || "",
          date: String(e.date || "").slice(0, 10),
          type: e.type || "",
          client_sextan_id: c.id ?? null,
          client_name: c.name || "",
          client_email: c.email || "",
          location: e.venue_name || e.location_name || e.location || "",
          address: e.venue_address || e.location_address || "",
          pax: Number(e.nbr_pax) || 0,
          delivery: from && to ? `livraison ${String(from).slice(0, 5)}-${String(to).slice(0, 5)}` : "",
        };
      });

    const res = await rpc("sync_sextan_apply", { p_events: events, p_from: dfrom, p_to: dto, p_lus: lus });
    return json({ ok: true, ...(res as Record<string, unknown>) });
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    await logError(msg, lus);
    return json({ error: msg }, 500);
  }
});
