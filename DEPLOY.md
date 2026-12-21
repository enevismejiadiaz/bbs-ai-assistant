# Despliegue BBS AI Assistant

## Railway (backend + WhatsApp)
- Root directory: `/`
- Build: `npm install`
- Start: `npm start`
- Healthcheck: `/health`
- Adjunta un volumen persistente montado en `/data`.
- Variables: `DATA_DIR=/data`, `PORT` (Railway la define), `ADMIN_PASSWORD`, `GEMINI_API_KEY`, `GEMINI_MODEL=gemini-2.5-flash`, `BUSINESS_NAME=BBS Streaming`, `BOT_NAME=Asistente BBS`, `MAX_HISTORY=16`, `ALLOWED_ORIGINS=https://<tu-panel>.vercel.app`.
- Escanea el QR desde el panel Vercel. No borres `/data/auth_info`.

## Vercel (panel)
- Importa el mismo repositorio como proyecto independiente.
- Root Directory: `web`.
- Framework preset: Other; Build Command vacío; Output Directory `.`.
- Antes de desplegar, cambia `web/config.js` para apuntar al dominio público de Railway.
- Copia el dominio final de Vercel a `ALLOWED_ORIGINS` en Railway y redepliega.

## Seguridad
Configura una contraseña de administrador larga y una API key válida de Gemini en las variables del servicio Railway. No guardes secretos en GitHub ni en `web/config.js`.
