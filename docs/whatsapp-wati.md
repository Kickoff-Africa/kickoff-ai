# WhatsApp via WATI

FAAN Assist answers WhatsApp messages through WATI. Anyone who messages the number gets a reply;
each phone number keeps its own conversation. Replies use the same live flight lookup and knowledge
base as the web chat.

## Setup

1. Set these environment variables, then redeploy:

   | Variable | Value |
   |---|---|
   | `WATI_API_TOKEN` | From the WATI dashboard: Developers, then API keys & agents. It needs permission to send messages. Shown once when created. |
   | `WATI_WEBHOOK_SECRET` | A long random string you choose. Protects the webhook URL. |
   | `WATI_API_HOST` | Optional. The host shown for your workspace; default `https://live-mt-server.wati.io`. EU: `https://eu-api.wati.io`. KSA: `https://ksa-api.wati.io`. |
   | `WATI_SANDBOX` | Optional. `true` only while testing with WATI's sandbox. |

2. In the WATI dashboard go to **Connectors, then Webhooks, then Add Webhook** and set:
   - URL: `https://api-faan.kickoff.africa/whatsapp/webhook?secret=<your WATI_WEBHOOK_SECRET>`
   - Status: **Enabled**
   - Events: **Message Received** and **Message Received (BSUID)**. Subscribe to both: WATI may send the BSUID version, which can arrive without a phone number, and the bot then replies to the conversation instead. If both arrive for one message, only one reply is sent. Do not subscribe to events for messages the bot sends itself.

3. Use WATI's **Trigger sample callback** to send a test payload, then message the number from a phone.

## Behaviour

- WATI does not sign webhooks, so requests without the right `?secret=` are rejected (401). Without `WATI_API_TOKEN` and `WATI_WEBHOOK_SECRET` the webhook returns 503. The secret is hidden in the server's request logs.
- The webhook answers 200 immediately and the reply goes out through WATI's API. WATI retries a webhook up to 144 times until it gets a 200, so repeated deliveries of one message are ignored.
- Only messages from customers are answered; the bot's own messages and other events are ignored.
- Long replies are split into several messages.
- One number can send 20 messages per 10 minutes; after that it is asked to wait.
- Text only. Images and voice notes get a "text messages only" reply.
- WhatsApp only lets a business reply freely within 24 hours of the customer's last message. This bot only ever replies, so that is fine.
