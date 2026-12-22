# WhatsApp via Twilio

FAAN Assist answers WhatsApp messages through Twilio. Anyone who messages the number gets a reply;
each phone number keeps its own conversation. Replies use the same live flight lookup and knowledge
base as the web chat.

## Setup

1. Set these environment variables, then redeploy:

   | Variable | Value |
   |---|---|
   | `TWILIO_ACCOUNT_SID` | From the Twilio console |
   | `TWILIO_AUTH_TOKEN` | From the Twilio console. Always required: Twilio signs incoming webhooks with it, and an API key secret cannot verify them |
   | `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` | Optional. If both are set, outgoing messages are sent with this API key instead of the Auth Token |
   | `TWILIO_WHATSAPP_NUMBER` | The WhatsApp sender, e.g. `+14155238886` (the sandbox number while testing) |
   | `TWILIO_WEBHOOK_URL` | Only if the public webhook URL differs from `APP_URL` + `/whatsapp/webhook` |

2. In the Twilio console, set the sender's (or the sandbox's) **When a message comes in** webhook to
   `POST https://api-faan.kickoff.africa/whatsapp/webhook`.

   Twilio signs each request with the URL it called. If you use a different URL (a proxy, a trailing
   slash), set `TWILIO_WEBHOOK_URL` to that exact URL or every request will get 403.

3. Sandbox only: each tester first sends Twilio's `join <word>` message to the sandbox number.

## Behaviour

- Requests without a valid `X-Twilio-Signature` are rejected (403). Without the three required variables the webhook returns 503.
- The webhook answers immediately and the reply is sent through Twilio's API, so slow answers never time out the webhook (Twilio gives up after 15 seconds).
- Replies over 1500 characters are split into several messages (Twilio's limit is 1600).
- One number can send 20 messages per 10 minutes; after that it is asked to wait.
- Text only. Images and voice notes get a "text messages only" reply.
- WhatsApp only lets a business reply freely within 24 hours of the user's last message. This bot only ever replies, so that is fine. Messages the bot starts itself would need an approved template.

## Changes from the Meta integration

The Meta WhatsApp Cloud API integration was removed: the `WHATSAPP_*` variables, the GET verification
handshake, and `POST /whatsapp/contacts` (linking numbers to accounts is no longer needed). Numbers
already linked keep their account; new numbers use the shared guest user.
