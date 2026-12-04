# Bitácora · Blog de notas

App web simple para guardar y clasificar notas. Un solo archivo HTML, sin dependencias ni build.

## Funciones
- Notas con título y texto, guardadas automáticamente en el navegador.
- Categorías (con opción de crear las tuyas) y notas fijadas.
- Búsqueda.
- Historial de versiones por nota, con restauración.
- Tema claro / oscuro.
- Copia de seguridad: exportar e importar en JSON.

## Estructura
```
public/index.html   La aplicación
wrangler.jsonc      Configuración para desplegar en Cloudflare
```

## Despliegue en Cloudflare
1. Cloudflare Dashboard → **Workers & Pages** → **Create** → **Import a repository**.
2. Elige este repositorio, rama `main`.
3. Deja el comando de build vacío y el de deploy como `npx wrangler deploy`.
4. Guarda y despliega. Cada `git push` a `main` vuelve a publicar la app.

Prueba local: abre `public/index.html` en el navegador.

## Datos
Las notas viven en el `localStorage` del navegador donde se abra la app. Usa **Exportar** (⬇) para respaldarlas.
