// Bitácora · Worker: sirve la app (public/), la API (/api) y el servidor MCP (/mcp).
// Las notas viven en D1 (binding DB). La clave de acceso está en la tabla settings (key = access_key).

import { oauthRoute, verifyToken, resourceMetadataUrl, CORS } from "./oauth.js";

const DEFAULT_CATS = ["Ideas", "Trabajo", "Personal", "Pendientes"];

const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });

function same(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function accessKey(env) {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'access_key'").first();
  return r ? r.value : null;
}

async function getCats(env) {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'cats'").first();
  try {
    const c = JSON.parse(r && r.value);
    if (Array.isArray(c) && c.length) return c;
  } catch (e) {}
  return DEFAULT_CATS.slice();
}

async function setCats(env, cats) {
  await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('cats', ?)")
    .bind(JSON.stringify(cats))
    .run();
}

const rowToNote = (r) => ({
  id: r.id,
  title: r.title,
  body: r.body,
  cat: r.cat,
  pin: !!r.pin,
  updated: r.updated,
  versions: (() => {
    try {
      return JSON.parse(r.versions || "[]");
    } catch (e) {
      return [];
    }
  })(),
});

async function upsert(env, n) {
  const id = String(n.id || "").slice(0, 40);
  if (!id) throw new Error("id requerido");
  await env.DB.prepare(
    "INSERT INTO notes (id, title, body, cat, pin, updated, versions) VALUES (?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET title = excluded.title, body = excluded.body, cat = excluded.cat, " +
      "pin = excluded.pin, updated = excluded.updated, versions = excluded.versions"
  )
    .bind(
      id,
      String(n.title || "").slice(0, 300),
      String(n.body || "").slice(0, 200000),
      String(n.cat || "Ideas").slice(0, 60),
      n.pin ? 1 : 0,
      Number(n.updated) || Date.now(),
      JSON.stringify(Array.isArray(n.versions) ? n.versions.slice(-20) : [])
    )
    .run();
}

async function allNotes(env) {
  const { results } = await env.DB.prepare("SELECT * FROM notes ORDER BY updated DESC").all();
  return results.map(rowToNote);
}

/* ---------------- API de la app web ---------------- */
async function api(request, env, url) {
  const key = await accessKey(env);
  const auth = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!same(auth, key)) return json({ error: "no autorizado" }, 401);

  const p = url.pathname;
  const m = request.method;

  if (p === "/api/state" && m === "GET") return json({ notes: await allNotes(env), cats: await getCats(env) });

  if (p === "/api/cats" && m === "PUT") {
    const c = await request.json();
    if (!Array.isArray(c)) return json({ error: "formato inválido" }, 400);
    await setCats(env, c.map((x) => String(x).slice(0, 60)).slice(0, 50));
    return json({ ok: true });
  }

  if (p === "/api/bulk" && m === "POST") {
    const b = await request.json();
    for (const n of b.notes || []) await upsert(env, n);
    if (Array.isArray(b.cats) && b.cats.length) await setCats(env, b.cats.slice(0, 50));
    return json({ ok: true, count: (b.notes || []).length });
  }

  const mm = p.match(/^\/api\/notes\/([\w-]+)$/);
  if (mm && m === "PUT") {
    const n = await request.json();
    n.id = mm[1];
    await upsert(env, n);
    return json({ ok: true });
  }
  if (mm && m === "DELETE") {
    await env.DB.prepare("DELETE FROM notes WHERE id = ?").bind(mm[1]).run();
    return json({ ok: true });
  }
  return json({ error: "no encontrado" }, 404);
}

/* ---------------- Servidor MCP (Streamable HTTP, JSON-RPC) ---------------- */
const TOOLS = [
  {
    name: "guardar_nota",
    description:
      "Guarda una nota nueva en el blog de notas Bitácora del usuario. Úsala cuando pida guardar información, ideas o pendientes.",
    inputSchema: {
      type: "object",
      properties: {
        titulo: { type: "string", description: "Título corto de la nota" },
        contenido: { type: "string", description: "Texto completo de la nota" },
        categoria: { type: "string", description: "Categoría (por defecto Ideas). Si no existe, se crea." },
        fijar: { type: "boolean", description: "Fijar la nota arriba" },
      },
      required: ["titulo", "contenido"],
    },
  },
  {
    name: "listar_notas",
    description: "Lista las notas más recientes de Bitácora, con filtro opcional por categoría.",
    inputSchema: {
      type: "object",
      properties: {
        categoria: { type: "string" },
        limite: { type: "number", description: "Máximo de notas (por defecto 20, tope 100)" },
      },
    },
  },
  {
    name: "buscar_notas",
    description: "Busca notas de Bitácora por texto en el título o el contenido.",
    inputSchema: {
      type: "object",
      properties: { consulta: { type: "string" } },
      required: ["consulta"],
    },
  },
  {
    name: "leer_nota",
    description: "Lee una nota completa de Bitácora a partir de su id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
];

const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });
const fdate = (t) => new Date(t).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const line = (n) => `- [${n.id}] ${n.title || "Sin título"} (${n.cat}${n.pin ? ", fijada" : ""}, ${fdate(n.updated)})`;

async function callTool(env, name, a) {
  a = a || {};
  if (name === "guardar_nota") {
    const titulo = String(a.titulo || "").trim();
    const contenido = String(a.contenido || "").trim();
    if (!titulo && !contenido) return text("Falta el título o el contenido.", true);
    const cats = await getCats(env);
    let cat = String(a.categoria || "").trim() || cats[0];
    const found = cats.find((c) => c.toLowerCase() === cat.toLowerCase());
    if (found) cat = found;
    else {
      cats.push(cat);
      await setCats(env, cats);
    }
    const n = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
      title: titulo,
      body: contenido,
      cat,
      pin: !!a.fijar,
      updated: Date.now(),
      versions: [],
    };
    await upsert(env, n);
    return text(`Nota guardada en la categoría «${cat}»: «${titulo || "Sin título"}» (id ${n.id}).`);
  }
  if (name === "listar_notas") {
    const lim = Math.min(Math.max(parseInt(a.limite) || 20, 1), 100);
    let notes = await allNotes(env);
    if (a.categoria) notes = notes.filter((n) => n.cat.toLowerCase() === String(a.categoria).toLowerCase());
    notes.sort((x, y) => (y.pin ? 1 : 0) - (x.pin ? 1 : 0) || y.updated - x.updated);
    if (!notes.length) return text("No hay notas.");
    return text(`${notes.length} notas (mostrando ${Math.min(lim, notes.length)}):\n` + notes.slice(0, lim).map(line).join("\n"));
  }
  if (name === "buscar_notas") {
    const k = String(a.consulta || "").toLowerCase();
    if (!k) return text("Falta la consulta.", true);
    const hits = (await allNotes(env)).filter((n) => (n.title + " " + n.body).toLowerCase().includes(k));
    if (!hits.length) return text("Sin resultados.");
    return text(
      hits
        .slice(0, 20)
        .map((n) => line(n) + "\n  " + n.body.replace(/\s+/g, " ").slice(0, 160))
        .join("\n")
    );
  }
  if (name === "leer_nota") {
    const r = await env.DB.prepare("SELECT * FROM notes WHERE id = ?").bind(String(a.id || "")).first();
    if (!r) return text("No existe una nota con ese id.", true);
    const n = rowToNote(r);
    return text(`${n.title || "Sin título"}\nCategoría: ${n.cat} · Editada: ${fdate(n.updated)}\n\n${n.body}`);
  }
  return text("Herramienta desconocida.", true);
}

async function rpc(env, msg) {
  const { id, method, params } = msg;
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  const err = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
  if (id === undefined || id === null) return null; // notificación
  try {
    if (method === "initialize")
      return ok({
        protocolVersion: (params && params.protocolVersion) || "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "bitacora-notas", version: "1.0.0" },
        instructions: "Blog de notas personal del usuario. Usa guardar_nota para guardar información.",
      });
    if (method === "ping") return ok({});
    if (method === "tools/list") return ok({ tools: TOOLS });
    if (method === "tools/call") return ok(await callTool(env, params && params.name, params && params.arguments));
    return err(-32601, "Método no soportado: " + method);
  } catch (e) {
    return err(-32603, "Error interno: " + (e && e.message));
  }
}

async function mcp(request, env, url) {
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!(await verifyToken(env, token)))
    return json({ error: "no autorizado" }, 401, {
      "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl(url)}"`,
    });

  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON inválido" } }, 400);
  }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => rpc(env, m)))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202 });
  }
  const res = await rpc(env, body);
  return res ? json(res) : new Response(null, { status: 202 });
}

const withCors = (res) => {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS)) r.headers.set(k, v);
  return r;
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    const dynamic =
      p.startsWith("/api/") || p === "/mcp" || p.startsWith("/mcp/") || p === "/authorize" || p === "/token" || p === "/register" || p.startsWith("/.well-known/");
    if (!dynamic) return env.ASSETS.fetch(request);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    try {
      let res;
      if (p.startsWith("/api/")) res = await api(request, env, url);
      else if (p === "/mcp" || p.startsWith("/mcp/")) res = await mcp(request, env, url);
      else res = await oauthRoute(request, env, url, accessKey, same);
      if (!res) res = json({ error: "no encontrado" }, 404);
      return withCors(res);
    } catch (e) {
      return withCors(json({ error: "error interno" }, 500));
    }
  },
};
