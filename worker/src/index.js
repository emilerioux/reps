/* ============================================================
   Workouts — minuterie de repos (Cloudflare Worker).

   Quand une série est validée, l'app envoie : l'abonnement push du
   téléphone, l'heure de fin du repos, et le texte de la notif. Un
   Durable Object par appareil garde ça et pose une alarme à la
   seconde ; à l'heure dite, il envoie la notif. Une nouvelle pause
   remplace la précédente ; « Passer » l'annule.

   Pas de compte, pas de base : l'abonnement ne sert qu'à envoyer
   SA propre notif à l'appareil qui l'a demandée.
   ============================================================ */

import { sendPush } from "./push.js";

const ORIGINS = ["https://emilerioux.github.io", "http://127.0.0.1:8811", "http://localhost:8811"];
/* Services push des navigateurs : on n'envoie nulle part ailleurs. */
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const MAX_AHEAD = 20 * 60 * 1000;

function cors(req) {
  const o = req.headers.get("Origin");
  return {
    "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0],
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}
const json = (req, data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...cors(req) } });

/* Valide l'abonnement envoyé par l'app. */
function subOf(body) {
  const s = body && body.sub;
  if (!s || typeof s.endpoint !== "string") return null;
  let u;
  try { u = new URL(s.endpoint); } catch (_) { return null; }
  if (u.protocol !== "https:" || !PUSH_HOSTS.test(u.hostname)) return null;
  const keys = s.keys || s;
  if (typeof keys.p256dh !== "string" || typeof keys.auth !== "string") return null;
  return { endpoint: s.endpoint, p256dh: keys.p256dh, auth: keys.auth };
}
const clip = (v, n) => String(v || "").slice(0, n);

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
    const path = new URL(req.url).pathname;

    if (path === "/api/vapid") return json(req, { key: env.VAPID_PUBLIC });

    if (req.method === "POST" && (path === "/api/rest" || path === "/api/rest/cancel")) {
      let body;
      try { body = await req.json(); } catch (_) { return json(req, { error: "json" }, 400); }
      const sub = subOf(body);
      if (!sub) return json(req, { error: "abonnement" }, 400);
      const stub = env.TIMER.get(env.TIMER.idFromName(sub.endpoint));

      if (path === "/api/rest/cancel") {
        await stub.fetch("https://t/cancel", { method: "POST" });
        return json(req, { ok: true });
      }
      const at = Number(body.at);
      const now = Date.now();
      if (!(at > now - 5000 && at < now + MAX_AHEAD)) return json(req, { error: "heure" }, 400);
      const msg = { title: clip(body.title, 80) || "Pause finie", body: clip(body.body, 160), tag: "repos" };
      await stub.fetch("https://t/set", { method: "POST", body: JSON.stringify({ sub, msg, at }) });
      return json(req, { ok: true });
    }
    return json(req, { error: "introuvable" }, 404);
  },
};

export class RestTimer {
  constructor(state, env) { this.state = state; this.env = env; }

  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/cancel") {
      await this.state.storage.deleteAlarm();
      await this.state.storage.delete("job");
      return new Response("ok");
    }
    const { sub, msg, at } = await req.json();
    await this.state.storage.put("job", { sub, msg });
    await this.state.storage.setAlarm(Math.max(at, Date.now()));
    return new Response("ok");
  }

  async alarm() {
    const job = await this.state.storage.get("job");
    if (!job) return;
    await this.state.storage.delete("job");
    await sendPush(job.sub, job.msg, this.env);
  }
}
