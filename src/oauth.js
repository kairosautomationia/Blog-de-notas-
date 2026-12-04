// OAuth 2.1 para el conector MCP: registro dinámico de clientes (RFC 7591), PKCE S256,
// metadatos de descubrimiento (RFC 8414 / RFC 9728) y tokens con caducidad y renovación.
// El dueño aprueba cada conexión escribiendo su clave de acceso en la pantalla /authorize.

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const rand = (n = 32) => hex(crypto.getRandomValues(new Uint8Array(n)));
const b64url = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const ACCESS_TTL = 3600; // 1 hora
const REFRESH_TTL = 60 * 60 * 24 * 30; // 30 días
const CODE_TTL = 300; // 5 minutos
const SCOPE = "notas";

export const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-expose-headers": "www-authenticate",
};

const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function okRedirect(u) {
  try {
    const x = new URL(u);
    if (x.hash) return false;
    return x.protocol === "https:" || (x.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(x.hostname));
  } catch (e) {
    return false;
  }
}

export function resourceMetadataUrl(url) {
  return `${url.origin}/.well-known/oauth-protected-resource`;
}

export async function verifyToken(env, token) {
  if (!token) return false;
  const r = await env.DB.prepare("SELECT expires FROM oauth_tokens WHERE hash = ? AND kind = 'access'")
    .bind(await sha256(token))
    .first();
  return !!r && r.expires > Date.now();
}

async function cleanup(env) {
  const now = Date.now();
  await env.DB.prepare("DELETE FROM oauth_tokens WHERE expires < ?").bind(now).run();
  await env.DB.prepare("DELETE FROM oauth_codes WHERE expires < ?").bind(now).run();
}

async function issue(env, clientId) {
  const at = rand(32);
  const rt = rand(32);
  const now = Date.now();
  await env.DB.prepare("INSERT INTO oauth_tokens (hash, kind, client_id, expires) VALUES (?, 'access', ?, ?)")
    .bind(await sha256(at), clientId, now + ACCESS_TTL * 1000)
    .run();
  await env.DB.prepare("INSERT INTO oauth_tokens (hash, kind, client_id, expires) VALUES (?, 'refresh', ?, ?)")
    .bind(await sha256(rt), clientId, now + REFRESH_TTL * 1000)
    .run();
  return { access_token: at, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: rt, scope: SCOPE };
}

async function getClient(env, id) {
  const r = await env.DB.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").bind(String(id || "")).first();
  if (!r) return null;
  let uris = [];
  try {
    uris = JSON.parse(r.redirect_uris);
  } catch (e) {}
  return { id: r.client_id, name: r.name, uris };
}

function page(title, body, status = 200) {
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;font:16px/1.5 system-ui,sans-serif;background:#f5f6fa;color:#1d2030;display:grid;place-items:center;min-height:100vh}
.c{background:#fff;border:1px solid #e3e5ee;border-radius:16px;padding:28px;width:min(420px,92vw);box-shadow:0 4px 18px rgba(20,24,50,.08)}
h1{font-size:20px;margin:8px 0 4px}p{color:#6b7087;margin:6px 0 14px}input[type=password]{width:100%;padding:11px;border:1px solid #e3e5ee;border-radius:10px;font:inherit}
.r{display:flex;gap:8px;margin-top:14px}button{flex:1;padding:11px;border-radius:10px;border:1px solid #e3e5ee;background:#f0f1f7;font:inherit;cursor:pointer}
button.ok{background:#4f46e5;color:#fff;border-color:#4f46e5;font-weight:600}.e{color:#dc2626;margin:8px 0 0}</style></head><body><div class="c">${body}</div></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy": "frame-ancestors 'none'",
    },
  });
}

function consent(p, client, error) {
  const hidden = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "response_type", "scope", "resource"]
    .map((k) => `<input type="hidden" name="${k}" value="${esc(p[k] || "")}">`)
    .join("");
  return page(
    "Autorizar acceso",
    `<div style="font-size:30px">📒</div><h1>Autorizar acceso a Bitácora</h1>
<p><b>${esc(client.name || "Una aplicación")}</b> quiere guardar y leer notas en tu Bitácora.</p>
<form method="post" action="/authorize">${hidden}
<label>Tu clave de acceso<input type="password" name="key" autocomplete="current-password" autofocus required></label>
${error ? `<div class="e">${esc(error)}</div>` : ""}
<div class="r"><button type="submit" name="deny" value="1" formnovalidate>Cancelar</button><button class="ok" type="submit">Autorizar</button></div></form>`,
    error ? 401 : 200
  );
}

function redirectTo(uri, params) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { location: u.toString(), "cache-control": "no-store" } });
}

async function checkAuthParams(env, p) {
  const client = await getClient(env, p.client_id);
  if (!client) return { fail: page("Error", "<h1>Aplicación no registrada</h1><p>Vuelve a intentar la conexión desde Claude.</p>", 400) };
  if (!client.uris.includes(p.redirect_uri)) return { fail: page("Error", "<h1>Dirección de retorno no válida</h1>", 400) };
  if (p.response_type !== "code") return { fail: redirectTo(p.redirect_uri, { error: "unsupported_response_type", state: p.state }) };
  if (!p.code_challenge || (p.code_challenge_method || "plain") !== "S256")
    return { fail: redirectTo(p.redirect_uri, { error: "invalid_request", error_description: "Se requiere PKCE S256", state: p.state }) };
  return { client };
}

/** Devuelve una Response si la ruta es de OAuth, o null si no lo es. */
export async function oauthRoute(request, env, url, getKey, same) {
  const p = url.pathname;
  const origin = url.origin;

  if (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp")
    return json({ resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ["header"], scopes_supported: [SCOPE] });

  if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/oauth-authorization-server/mcp")
    return json({
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [SCOPE],
    });

  if (p === "/register" && request.method === "POST") {
    let b;
    try {
      b = await request.json();
    } catch (e) {
      return json({ error: "invalid_client_metadata" }, 400);
    }
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
    if (!uris.length || uris.length > 10 || !uris.every(okRedirect))
      return json({ error: "invalid_redirect_uri", error_description: "redirect_uris debe ser https (o localhost)" }, 400);
    const id = "c_" + rand(12);
    const name = String(b.client_name || "").slice(0, 80);
    await env.DB.prepare("INSERT INTO oauth_clients (client_id, redirect_uris, name, created) VALUES (?, ?, ?, ?)")
      .bind(id, JSON.stringify(uris), name, Date.now())
      .run();
    return json(
      {
        client_id: id,
        client_name: name,
        redirect_uris: uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201
    );
  }

  if (p === "/authorize") {
    if (request.method === "GET") {
      const q = Object.fromEntries(url.searchParams);
      const v = await checkAuthParams(env, q);
      if (v.fail) return v.fail;
      return consent(q, v.client);
    }
    if (request.method === "POST") {
      const f = Object.fromEntries((await request.formData()).entries());
      const v = await checkAuthParams(env, f);
      if (v.fail) return v.fail;
      if (f.deny) return redirectTo(f.redirect_uri, { error: "access_denied", state: f.state });
      if (!same(String(f.key || ""), await getKey(env))) return consent(f, v.client, "Clave incorrecta.");
      const code = rand(24);
      await cleanup(env);
      await env.DB.prepare("INSERT INTO oauth_codes (hash, client_id, redirect_uri, challenge, expires) VALUES (?, ?, ?, ?, ?)")
        .bind(await sha256(code), v.client.id, f.redirect_uri, f.code_challenge, Date.now() + CODE_TTL * 1000)
        .run();
      return redirectTo(f.redirect_uri, { code, state: f.state });
    }
  }

  if (p === "/token" && request.method === "POST") {
    let b = {};
    const ct = request.headers.get("content-type") || "";
    try {
      b = ct.includes("json") ? await request.json() : Object.fromEntries((await request.formData()).entries());
    } catch (e) {
      return json({ error: "invalid_request" }, 400);
    }
    const bad = (error, d) => json({ error, ...(d ? { error_description: d } : {}) }, 400);

    if (b.grant_type === "authorization_code") {
      const h = await sha256(String(b.code || ""));
      const row = await env.DB.prepare("SELECT * FROM oauth_codes WHERE hash = ?").bind(h).first();
      await env.DB.prepare("DELETE FROM oauth_codes WHERE hash = ?").bind(h).run(); // un solo uso
      if (!row || row.expires < Date.now()) return bad("invalid_grant", "Código inválido o vencido");
      if (row.client_id !== b.client_id || row.redirect_uri !== b.redirect_uri) return bad("invalid_grant", "Cliente o dirección no coinciden");
      const verifier = String(b.code_verifier || "");
      if (verifier.length < 43 || verifier.length > 128) return bad("invalid_grant", "code_verifier inválido");
      const calc = b64url(await crypto.subtle.digest("SHA-256", enc.encode(verifier)));
      if (calc !== row.challenge) return bad("invalid_grant", "PKCE no coincide");
      return json(await issue(env, row.client_id));
    }

    if (b.grant_type === "refresh_token") {
      const h = await sha256(String(b.refresh_token || ""));
      const row = await env.DB.prepare("SELECT * FROM oauth_tokens WHERE hash = ? AND kind = 'refresh'").bind(h).first();
      if (!row || row.expires < Date.now()) return bad("invalid_grant", "Token de renovación inválido o vencido");
      if (b.client_id && b.client_id !== row.client_id) return bad("invalid_grant", "Cliente no coincide");
      await env.DB.prepare("DELETE FROM oauth_tokens WHERE hash = ?").bind(h).run(); // rotación
      return json(await issue(env, row.client_id));
    }
    return bad("unsupported_grant_type");
  }

  return null;
}
