// admin-users — gestion des comptes GreenLoop (réservée à la permission « admin.comptes »).
// verify_jwt = false : l'appelant est authentifié et contrôlé ici même.
//
// POST { action, ... }
//   list                                   -> comptes + email, dernière connexion, statut
//   create   { email, prenom, nom_famille, role, password? }  -> { user, password }
//   update   { user_id, email?, prenom?, nom_famille?, role?, acces? ('actif'|'desactive'|'attente') }
//   reset_password { user_id, password? }  -> { password }
//   delete   { user_id }
// Chaque action modifiante est tracée dans public.admin_journal.

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "content-type": "application/json" } });

const URL_ = Deno.env.get("SUPABASE_URL") || "";
const ANON = Deno.env.get("SUPABASE_ANON_KEY") || "";
const SR = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const srH = { apikey: SR, Authorization: `Bearer ${SR}`, "content-type": "application/json" };

class HttpErr extends Error { constructor(public status: number, msg: string) { super(msg); } }

async function rest(path: string, init: RequestInit = {}) {
  const r = await fetch(`${URL_}/rest/v1/${path}`, { ...init, headers: { ...srH, ...(init.headers || {}) } });
  const t = await r.text();
  let d: unknown = null; try { d = t ? JSON.parse(t) : null; } catch { d = t; }
  if (!r.ok) {
    const m = (d && typeof d === "object" && "message" in (d as Record<string, unknown>)) ? String((d as Record<string, unknown>).message) : String(t).slice(0, 300);
    throw new HttpErr(400, m);
  }
  return d;
}
async function authAdmin(path: string, init: RequestInit = {}) {
  const r = await fetch(`${URL_}/auth/v1/admin/${path}`, { ...init, headers: { ...srH, ...(init.headers || {}) } });
  const t = await r.text();
  let d: Record<string, unknown> = {}; try { d = t ? JSON.parse(t) : {}; } catch { /* */ }
  if (!r.ok) throw new HttpErr(400, String(d.msg || d.message || d.error_description || d.error || t).slice(0, 300));
  return d;
}

const label = (p: Record<string, unknown> | undefined) => {
  if (!p) return "";
  const pr = String(p.prenom || "").trim(), nf = String(p.nom_famille || "").trim();
  return pr ? (pr + (nf ? " " + nf[0].toUpperCase() + "." : "")) : String(p.nom || "");
};
function genPassword() {
  const al = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  const b = new Uint8Array(10); crypto.getRandomValues(b);
  return Array.from(b, (x) => al[x % al.length]).join("");
}
const BAN_FOREVER = "876000h";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Méthode non autorisée" }, 405);
  try {
    const authHeader = req.headers.get("Authorization") || "";
    if (!authHeader) return json({ error: "Non authentifié" }, 401);
    const uRes = await fetch(`${URL_}/auth/v1/user`, { headers: { Authorization: authHeader, apikey: ANON } });
    if (!uRes.ok) return json({ error: "Session invalide, reconnecte-toi" }, 401);
    const caller = await uRes.json();
    const callerId: string = caller?.id;
    if (!callerId) return json({ error: "Utilisateur inconnu" }, 401);

    // Droits de l'appelant
    const cp = (await rest(`profiles?id=eq.${callerId}&select=*,roles(permissions)`)) as Record<string, unknown>[];
    const me = cp && cp[0];
    const perms: string[] = (me?.roles as { permissions?: string[] } | null)?.permissions || [];
    const allowed = me && me.actif !== false && !me.en_attente && (me.role === "admin" || perms.includes("admin.comptes"));
    if (!allowed) return json({ error: "Réservé aux gestionnaires de comptes" }, 403);
    const meLabel = label(me);

    const journal = (action: string, cibleId: string | null, cibleLabel: string, details: unknown = null) =>
      rest("admin_journal", {
        method: "POST", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ par_user: callerId, par_label: meLabel, action, cible_user: cibleId, cible_label: cibleLabel, details }),
      }).catch(() => null);

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "");

    if (action === "list") {
      const [profiles, au] = await Promise.all([
        rest("profiles?select=*&order=nom") as Promise<Record<string, unknown>[]>,
        authAdmin("users?per_page=1000"),
      ]);
      const byId: Record<string, Record<string, unknown>> = {};
      ((au.users as Record<string, unknown>[]) || []).forEach((u) => (byId[String(u.id)] = u));
      const users = profiles.map((p) => {
        const u = byId[String(p.id)] || {};
        return {
          ...p,
          email: u.email || null,
          last_sign_in_at: u.last_sign_in_at || null,
          auth_created_at: u.created_at || null,
          email_confirmed_at: u.email_confirmed_at || null,
          banned_until: u.banned_until || null,
        };
      });
      return json({ users });
    }

    const targetId = String(body?.user_id || "");
    const loadTarget = async () => {
      const r = (await rest(`profiles?id=eq.${targetId}&select=*`)) as Record<string, unknown>[];
      if (!r || !r[0]) throw new HttpErr(404, "Compte introuvable");
      return r[0];
    };
    const roleExists = async (code: string) => {
      const r = (await rest(`roles?code=eq.${encodeURIComponent(code)}&select=code,permissions`)) as Record<string, unknown>[];
      return r && r[0];
    };

    if (action === "create") {
      const email = String(body.email || "").trim().toLowerCase();
      const prenom = String(body.prenom || "").trim(), nf = String(body.nom_famille || "").trim();
      const role = String(body.role || "livreur");
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "Email invalide" }, 400);
      if (!prenom || !nf) return json({ error: "Prénom et nom requis" }, 400);
      if (!(await roleExists(role))) return json({ error: "Rôle inconnu" }, 400);
      const password = String(body.password || "") || genPassword();
      if (password.length < 8) return json({ error: "Mot de passe : 8 caractères minimum" }, 400);
      const u = await authAdmin("users", {
        method: "POST",
        body: JSON.stringify({
          email, password, email_confirm: true,
          user_metadata: { created_by_admin: "true", prenom, nom_famille: nf, nom: `${prenom} ${nf}`, role },
        }),
      });
      const id = String(u.id || "");
      // Le déclencheur crée le profil ; on s'assure de son état (actif, rôle)
      if (id) {
        await rest(`profiles?id=eq.${id}`, {
          method: "PATCH", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ prenom, nom_famille: nf, nom: `${prenom} ${nf}`, role, actif: true, en_attente: false }),
        });
      }
      await journal("creation", id, `${prenom} ${nf[0].toUpperCase()}.`, { email, role });
      return json({ ok: true, user_id: id, password });
    }

    if (action === "update") {
      if (!targetId) return json({ error: "user_id manquant" }, 400);
      const t = await loadTarget();
      const patch: Record<string, unknown> = {};
      const changes: Record<string, unknown> = {};
      if (body.prenom !== undefined) patch.prenom = String(body.prenom).trim() || null;
      if (body.nom_famille !== undefined) patch.nom_famille = String(body.nom_famille).trim() || null;
      if (patch.prenom !== undefined || patch.nom_famille !== undefined) {
        const pr = (patch.prenom ?? t.prenom ?? "") as string, nf = (patch.nom_famille ?? t.nom_famille ?? "") as string;
        patch.nom = `${pr} ${nf}`.trim() || t.nom;
      }
      if (body.role !== undefined && body.role !== t.role) {
        const r = await roleExists(String(body.role));
        if (!r) return json({ error: "Rôle inconnu" }, 400);
        if (targetId === callerId && body.role !== "admin" && !((r.permissions as string[]) || []).includes("admin.comptes"))
          return json({ error: "Tu ne peux pas te retirer toi-même la gestion des comptes" }, 400);
        patch.role = body.role; changes.role = [t.role, body.role];
      }
      let ban: string | null = null;
      if (body.acces !== undefined) {
        const a = String(body.acces);
        if (targetId === callerId && a !== "actif") return json({ error: "Tu ne peux pas désactiver ton propre compte" }, 400);
        const cur = t.en_attente ? "attente" : (t.actif === false ? "desactive" : "actif");
        if (a !== cur) {
          if (a === "actif") { patch.actif = true; patch.en_attente = false; ban = "none"; }
          else if (a === "desactive") { patch.actif = false; patch.en_attente = false; ban = BAN_FOREVER; }
          else if (a === "attente") { patch.actif = false; patch.en_attente = true; ban = "none"; }
          else return json({ error: "Accès inconnu" }, 400);
          changes.acces = [cur, a];
        }
      }
      if (body.email !== undefined) {
        const email = String(body.email).trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "Email invalide" }, 400);
        const au = await authAdmin(`users/${targetId}`);
        if (String(au.email || "").toLowerCase() !== email) {
          await authAdmin(`users/${targetId}`, { method: "PUT", body: JSON.stringify({ email, email_confirm: true }) });
          changes.email = [au.email, email];
        }
      }
      if (Object.keys(patch).length) {
        await rest(`profiles?id=eq.${targetId}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(patch) });
      }
      if (ban) await authAdmin(`users/${targetId}`, { method: "PUT", body: JSON.stringify({ ban_duration: ban }) });
      if (patch.prenom !== undefined || patch.nom_famille !== undefined) changes.nom = [t.nom, patch.nom];
      if (Object.keys(changes).length) await journal("modification", targetId, label({ ...t, ...patch }), changes);
      return json({ ok: true });
    }

    if (action === "reset_password") {
      if (!targetId) return json({ error: "user_id manquant" }, 400);
      const t = await loadTarget();
      const password = String(body.password || "") || genPassword();
      if (password.length < 8) return json({ error: "Mot de passe : 8 caractères minimum" }, 400);
      await authAdmin(`users/${targetId}`, { method: "PUT", body: JSON.stringify({ password }) });
      await journal("mot_de_passe", targetId, label(t));
      return json({ ok: true, password });
    }

    if (action === "delete") {
      if (!targetId) return json({ error: "user_id manquant" }, 400);
      if (targetId === callerId) return json({ error: "Impossible de supprimer son propre compte" }, 400);
      const t = await loadTarget();
      if (t.role === "admin" && t.actif !== false && !t.en_attente) {
        const others = (await rest(`profiles?role=eq.admin&actif=eq.true&en_attente=eq.false&id=neq.${targetId}&select=id`)) as unknown[];
        if (!others.length) return json({ error: "Impossible : c'est le dernier administrateur actif" }, 400);
      }
      await rest(`profiles?id=eq.${targetId}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
      await authAdmin(`users/${targetId}`, { method: "DELETE" });
      await journal("suppression", null, label(t), { ancien_id: targetId });
      return json({ ok: true });
    }

    return json({ error: "Action inconnue" }, 400);
  } catch (e) {
    const status = e instanceof HttpErr ? e.status : 500;
    return json({ error: String((e as Error)?.message || e) }, status);
  }
});
