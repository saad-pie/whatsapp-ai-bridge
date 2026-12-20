# WhatsApp AI Bridge

A small Node.js service that connects a WhatsApp account to the Kilo AI gateway. It runs as a container, exposes a protected QR-pairing page, and replies to selected incoming WhatsApp messages.

> **Status:** The initial application files are committed. A live Back4App deployment and end-to-end WhatsApp pairing have not yet been verified.

## Features

- WhatsApp Web connection using Baileys.
- Browser-based QR pairing at a token-protected route.
- AI replies through Kilo's `kilo-auto/free` model route; no Kilo API key or Authorization header is configured by this app.
- Trigger replies with the `!ai ` prefix, or allow one sender to message without the prefix.
- Keeps a short in-memory conversation history per chat.
- Reconnects after ordinary connection drops and persists WhatsApp session credentials when the storage directory is persistent.
- Lightweight Express health endpoint at `/`.

## Requirements

- A container host, such as Back4App Containers.
- Node.js 20 or newer if running locally.
- Persistent writable storage for the WhatsApp session directory.
- A WhatsApp account that you can link using WhatsApp's **Linked devices** feature.

## Configuration

Set these environment variables in your container host:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3080` | HTTP server port. |
| `QR_TOKEN` | `changeme123` | Secret required to open the QR page and QR image endpoint. Set a long, unique secret before exposing the service. |
| `ALLOWED_NUMBER` | *(empty)* | Optional sender phone number allowed to chat without the `!ai ` prefix. Use the full international number with country code; non-digits are stripped. |
| `AUTH_DIR` | `/data/whatsapp-auth` | Directory used to store WhatsApp login credentials. Mount persistent storage here. |

**Important:** Never deploy with the default `QR_TOKEN`. Anyone who obtains the token can view the pairing QR while it is available. Keep the token private and use HTTPS.

If `ALLOWED_NUMBER` is empty, messages are only handled when they begin with `!ai `. If it is set, messages from that sender are also handled without the prefix.

## Deploying to Back4App

1. Create a Back4App Container deployment from this GitLab repository:
   [steveai-group/whatsapp-ai-bridge](https://gitlab.com/steveai-group/whatsapp-ai-bridge).
2. Use the repository's `Dockerfile` to build the container.
3. Configure the environment variables above. Set a strong `QR_TOKEN`.
4. Configure persistent storage so that the container path `/data` survives restarts. The app stores its WhatsApp session under `/data/whatsapp-auth` by default.
5. Ensure the platform routes HTTP traffic to port `3080` (or passes the selected port through `PORT`).
6. Deploy and open the service's HTTPS URL.

The Docker image uses Node 20 Alpine and sets Node's heap limit to 192 MB. The container listens on `0.0.0.0`.

## Pairing WhatsApp

1. Open:

   ```text
   https://YOUR-APP-URL/qr?token=YOUR_QR_TOKEN
   ```

2. In WhatsApp on your phone, open **Settings → Linked devices → Link a device**.
3. Scan the QR code shown on the page.
4. Keep the persistent `/data` storage attached. The saved session should allow the service to reconnect without scanning again after a normal restart.

The QR page refreshes the QR image automatically. The QR image endpoint is also protected by the same token. When WhatsApp is already connected or no QR is available, the image endpoint responds with HTTP 204.

If WhatsApp reports that the session has been logged out, the service will not automatically pair again. Remove the old persisted auth data from `AUTH_DIR`, restart the service, and scan a newly generated QR code.

## Using the bot

Send a WhatsApp message beginning with `!ai `:

```text
!ai Explain photosynthesis in simple terms.
```

If `ALLOWED_NUMBER` is configured, that sender can send a normal message without the prefix. Other senders still need the prefix.

The service ignores its own outgoing messages and WhatsApp status broadcasts. Text, extended text, and image/video captions are considered as message content. Long AI replies are split into smaller WhatsApp messages.

## HTTP endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/` | Basic health check; returns `200 OK`. |
| `GET` | `/qr?token=...` | Protected HTML pairing page. |
| `GET` | `/qr/image?token=...` | Protected QR image; returns `204` when no QR is available. |

The QR endpoints require the exact `QR_TOKEN` query parameter and send no-cache headers.

## Run locally

Install dependencies and start the service:

```bash
npm install
QR_TOKEN="replace-with-a-long-random-secret" npm start
```

For local use, make sure the configured `AUTH_DIR` is writable. To use the default path:

```bash
mkdir -p /data/whatsapp-auth
```

Then open `http://localhost:3080/qr?token=YOUR_QR_TOKEN` and pair WhatsApp as described above.

Alternatively, build and run the Docker image:

```bash
docker build -t whatsapp-ai-bridge .
docker run --rm -p 3080:3080 \
  -e QR_TOKEN="replace-with-a-long-random-secret" \
  -v whatsapp-auth:/data \
  whatsapp-ai-bridge
```

## AI gateway and message handling

The service sends prompts to:

```text
https://ai-gateway.kilo.ai/api/v1/chat/completions
```

It requests the `kilo-auto/free` model route, uses non-streaming responses, limits generated output to 600 tokens, and applies a 25-second request timeout. No gateway API key is configured in this project.

**Privacy note:** Messages selected for AI processing, along with the short in-memory chat context, are sent to the Kilo gateway to generate replies. Do not use this bridge for confidential or sensitive conversations unless you have reviewed the relevant service privacy terms and are comfortable with that data flow.

## Operational notes

- Conversation history is held in memory; it is not durable and is cleared when the process restarts.
- The app retains up to six history entries per chat and up to 100 chat histories.
- WhatsApp authentication is stored separately in `AUTH_DIR`; persistent storage is important to avoid repeated pairing.
- The app attempts to reconnect after non-logout disconnects.
- This project does not currently include a test suite or automated CI pipeline.

## Troubleshooting

- **The health URL does not respond:** Check that the container is running and that the platform routes traffic to the configured `PORT`.
- **The QR page says unauthorized:** Check the `QR_TOKEN` value in the URL.
- **No QR appears:** Check the container logs for WhatsApp connection errors and confirm the service can write to `AUTH_DIR`.
- **The bot does not answer:** Confirm the message starts with `!ai `, or verify that `ALLOWED_NUMBER` matches the sender's full international number.
- **AI replies fail:** Check the container logs and the Kilo gateway response. Requests time out after 25 seconds.
- **It asks to pair after every restart:** Verify that `/data` is mounted as persistent storage and that `AUTH_DIR` points inside it.

## Repository

[GitLab repository](https://gitlab.com/steveai-group/whatsapp-ai-bridge)
