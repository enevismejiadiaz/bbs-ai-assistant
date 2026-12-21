# BBS AI Assistant

Bot de WhatsApp con QR (Baileys), Gemini, memoria persistente SQLite y panel web.

## Requisitos
- Node.js 20 o superior.
- Un número de WhatsApp que puedas vincular como dispositivo.
- API key de Google AI Studio (puede existir nivel gratuito sujeto a región, modelo y cuotas).

## Instalación en Windows
1. Instala Node.js 20+ desde https://nodejs.org/.
2. Descomprime el proyecto.
3. Abre CMD dentro de la carpeta `bbs-ai-whatsapp`.
4. Ejecuta:
   ```bash
   npm install
   ```
5. Copia `.env.example` como `.env`.
6. Abre `.env` y configura `ADMIN_PASSWORD` y `GEMINI_API_KEY`.
7. Inicia:
   ```bash
   npm start
   ```
8. Abre http://localhost:3000
9. Inicia sesión con `ADMIN_PASSWORD` y escanea el QR desde WhatsApp > Dispositivos vinculados.

## Configurar Gemini
1. Entra en https://aistudio.google.com/app/apikey
2. Crea una API key.
3. Pégala en `GEMINI_API_KEY` dentro de `.env`.
4. El modelo predeterminado es `gemini-2.5-flash`. Si no está habilitado para tu proyecto, elige un modelo disponible en Google AI Studio.

No compartas la API key ni subas `.env` a GitHub.

## Funciones
- Memoria de mensajes por cliente en `data/bbs.sqlite`.
- Atención separada por conversación; cada cliente tiene su propia cola de procesamiento.
- Panel para ver conversaciones y responder manualmente.
- Pausar/reactivar la IA por cliente para tomar control humano.
- Entrada de texto, imágenes y notas de voz compatibles con los tipos multimedia que Baileys pueda descargar. Gemini recibe imagen/audio como contenido multimodal y genera respuesta.
- Los grupos se ignoran por defecto.

## Personalizar el negocio
Edita en `.env`:
- `BUSINESS_NAME`
- `BOT_NAME`
- `MAX_HISTORY`

Antes de usarlo con clientes, añade al prompt del sistema tus precios, catálogo, reglas de pago, horarios y políticas verificadas. No pongas contraseñas ni datos privados de clientes en el prompt.

## Seguridad y operación
- Cambia la contraseña de administrador antes de iniciar.
- El panel está pensado para ejecutarse en una red privada/local. No lo publiques directamente en internet sin HTTPS, autenticación robusta, rate limiting y protección adicional.
- No borres `auth_info/`: contiene la sesión vinculada. Protégela como una contraseña.
- La base de datos `data/bbs.sqlite` contiene conversaciones y datos personales; limita su acceso y define una política de retención.
- Para desvincular, cierra el proceso y elimina `auth_info/`, luego vuelve a iniciar y escanea el QR.
- Baileys es una integración no oficial con WhatsApp Web. Puede desconectarse o dejar de funcionar por cambios del servicio. Evita mensajes masivos, spam y automatizaciones no solicitadas. Para operación comercial crítica, usa WhatsApp Business Platform oficial.

## Límites actuales
- El bot no confirma pagos ni procesa pedidos; solo conversa.
- La transcripción de audio es interpretada por Gemini, no se almacena una transcripción separada.
- El panel es una base funcional inicial, no un CRM multiusuario con roles.
- La cuota gratuita de Gemini puede variar y agotarse. El servidor, internet y equipo deben permanecer encendidos.
