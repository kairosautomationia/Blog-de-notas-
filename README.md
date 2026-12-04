# Bitácora · Blog de notas

App de notas (categorías, búsqueda, historial de versiones, tema claro/oscuro) con base de datos D1 en Cloudflare y un servidor MCP para guardar notas desde Claude.

## Estructura
```
public/index.html   La aplicación web
src/index.js        Worker: /api (app), /mcp (conector de Claude)
wrangler.jsonc      Worker + assets + base D1 (blog-de-notas-db)
```

## Despliegue
Cloudflare → Workers & Pages → Create → Import a repository → este repo, rama `main`.
Build vacío, deploy: `npx wrangler deploy`. La base D1 ya está creada y enlazada en `wrangler.jsonc`.

## Acceso
La clave de acceso está en la tabla `settings` de D1 (`key = 'access_key'`), no en este repositorio.
- La app la pide la primera vez que se abre desde la URL pública.
- Para cambiarla: `UPDATE settings SET value = 'nueva-clave' WHERE key = 'access_key';`

## Conector MCP (Claude)
URL: `https://<tu-worker>.workers.dev/mcp/<clave-de-acceso>`

Claude → Ajustes → Conectores → Agregar conector personalizado → pega esa URL (sin OAuth).

Herramientas: `guardar_nota`, `listar_notas`, `buscar_notas`, `leer_nota`.
Las notas guardadas desde el chat aparecen en la app al abrirla o volver a ella.
