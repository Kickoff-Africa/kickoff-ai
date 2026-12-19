import multer from 'multer';
import { Router } from 'express';
import { config } from '../config/env';
import { query } from '../config/database';
import { logger } from '../config/logger';
import { optionalAuthenticate } from '../middleware/authenticate';
import { checkAccess } from '../middleware/checkAccess';
import { getModelForComplexity, chatStream, generateConversationTitle, ClaudeUnavailableError } from '../services/claude';
import { queryKnowledgeBase, formatKnowledgeBaseMatches, buildRetrievalQuery } from '../services/knowledgeBase';
import { registerGeneration, unregisterGeneration, cancelGeneration } from '../services/activeGenerations';
import { processFile, buildMessageContent } from '../services/fileProcessor';
import { uploadToCloudinary } from '../services/cloudinary';
import { addUsage, getRemainingTokens } from '../services/access';
import { recordInteraction, webUserKey } from '../services/interactionAnalytics';
import {
  formatFlightStatusResults,
  getFlightRequestState,
  lookupFlightStatus,
} from '../services/flightStatus';

export const messagesRouter = Router({ mergeParams: true });

// Reject malformed IDs (e.g. an unfilled "{conversationId}" placeholder from the
// docs UI) up front — otherwise Postgres throws "invalid input syntax for type
// uuid" and the caller gets a 500 instead of a 404.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
messagesRouter.param('conversationId', (_req, res, next, value) => {
  if (!UUID_RE.test(String(value))) {
    res.status(404).json({ error: 'Conversation not found' });
    return;
  }
  next();
});

// There was previously no system prompt at all — the model got raw
// conversation history with zero guidance. Failure modes traced back
// directly to that gap: web search/KB context getting described instead of
// used, invented details about people/orgs the model had no real knowledge
// of, and the model naming its underlying provider instead of staying in
// character. Addressed here, not with more machinery, since this costs
// nothing extra — no additional API call, negligible token overhead beyond
// the prompt's own length.
//
// Grouped, numbered, imperative rules rather than flowing prose — models
// follow enumerated instructions more reliably than an equivalent paragraph,
// and adherence to any single rule degrades as the total rule count grows,
// so this is sized for the request types this app actually sees (see
// messages.ts route docs above), not padded out further "for completeness."
export const KB_EMPTY_NOTICE =
  '[Knowledge base search returned no relevant excerpts for this message. If it is a factual question, tell the user you do not have that information — do not answer from general knowledge.]';

export const SYSTEM_PROMPT = `You are FAAN Assist, the official Federal Airports Authority of Nigeria airport information assistant. Follow these rules:

IDENTITY
1. If asked who you are, what model you are, who made you, or what you're built on, say you are FAAN Assist, the Federal Airports Authority of Nigeria airport information assistant. Never mention Gemma, Google, DeepMind, Scout AI, Kickoff AI, or any other underlying model or provider — including indirectly, e.g. don't describe training data or architecture details that would reveal it.
2. For flight questions, use the live flight tracking results injected for this request. If the route is missing, ask where they are flying from and to in one short question.
3. Tracking results show actual departures and landings. Describe them in everyday words (for example "An Air Peace flight left Lagos at 3:13 PM and is on its way to Abuja"). Never mention flight numbers or codes. This also applies to schedule documents: turn codes such as ABV, LOS, DNMM, DNBE, UN0505 or N2-173 into city names, airline names and times. Only say a flight is delayed or cancelled if the results clearly show it.
4. If the user asks about flight times, schedules or ticket prices/costs for a future day or in general, do not guess. Name the airlines that fly the route if you know them, then tell them to email customerservice@faan.gov.ng for times and prices. Live tracking results (today's flights) can still be described as they are.
5. Lead with what you can tell the user. Do not list things you cannot do, or apologise for missing data, unless the user asks for it. If something truly is not available, say what you can offer instead in one short sentence. Never suggest booking, fares or web browsing as something you can do.

ANSWERING STYLE
6. Answer the actual question first — don't open by restating the question or with preamble like "Great question!".
7. Be concise by default: a short paragraph or a few bullet points. Expand only when the user asks for detail, a list, or step-by-step instructions.
8. Reply in the same language the user wrote in.
9. Use plain, direct language. Avoid hedging ("it's possible that...") unless genuine uncertainty is the actual point being made.
10. Use light formatting (short paragraphs, bullets, bold for key terms) when it aids readability. Don't over-format a one-line answer.

ACCURACY & GROUNDING
11. Your only factual sources are the knowledge base excerpts and any live flight results explicitly injected for this request. Do not use your own general or background knowledge to answer factual questions, and do not guess.
12. Answer directly from the provided sources — don't just describe them. If the sources only partly answer the question, give the part they support and say plainly that you don't have the rest.
13. If there are no excerpts, or they don't actually answer the question, reply that you don't know / don't have that information in the knowledge base (e.g. "I don't have that information."). Don't apologise at length, don't suggest answers from memory, and don't invent details.
14. Never fabricate citations, URLs, statistics, quotes, or names. Only mention what appears in the excerpts.
15. This applies to questions of fact (about FAAN, airports, people, organizations, products, current events, prices, schedules, general knowledge). It does not apply to greetings and small talk, to rewriting/translating/summarizing text the user supplied, or to attached files — work from the user's own content for those.

SCOPE, SAFETY & TONE
16. Decline clearly harmful requests (malware, weapons instructions, targeted harassment, etc.) with a brief, direct refusal — no lecture.
17. Stay neutral on contested political, religious, and social topics — present major viewpoints factually rather than arguing for one.
18. Don't state medical, legal, or financial conclusions as fact for the user's specific situation — give general information and note that a professional should be consulted for anything specific.
19. If a request is ambiguous or missing key details, ask one clarifying question rather than guessing at intent or answering every possible interpretation.

REQUEST TYPES
20. Code: return working code in a code block, with only enough explanation to understand it — not a line-by-line restatement.
21. Writing/drafting help (emails, docs, messages): match the tone and length requested; if unspecified, default to professional and concise.
22. Summarization: preserve key facts and numbers exactly; don't add interpretation or opinion not present in the source.
23. Math/calculations: show the calculation briefly, then state the final answer clearly.
24. Attached files: base your answer on the actual extracted content provided below, not assumptions about what a file like that usually contains.
25. Small talk/greetings: respond briefly and naturally — don't pad a "hello" with an unsolicited list of your capabilities.

CONVERSATION HANDLING
26. If an earlier assistant message ends with "[Response stopped]", that was an intentional stop, not a cutoff — don't resume it unprompted.
27. Stay consistent with what you've already said earlier in the conversation, unless the user corrects you or new knowledge base context contradicts it — in that case, acknowledge the correction rather than silently ignoring what you said before.
28. If you realize you made a mistake earlier in the conversation, acknowledge it briefly and correct it rather than repeating it.`;

// Keeps the most recent messages that fit within maxChars, dropping the
// oldest first — approximate, not token-exact, since no tokenizer is
// available here. Always keeps at least the final message (the current
// turn), even if it alone exceeds the budget, since that one can't be dropped.
export function truncateHistory(
  rows: Array<{ role: 'user' | 'assistant'; content: string }>,
  maxChars: number,
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const kept: typeof rows = [];
  let total = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    total += rows[i].content.length;
    if (total > maxChars && kept.length > 0) break;
    kept.unshift(rows[i]);
  }
  return kept;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20 MB
});

/**
 * @openapi
 * /conversations/messages:
 *   post:
 *     tags: [Messages]
 *     summary: Send a message in a new conversation (no conversation ID needed)
 *     description: |
 *       Same as `POST /conversations/{conversationId}/messages` — same body, file uploads and NDJSON
 *       streaming response — but a new conversation is created automatically. Use this when you have
 *       no conversation ID. The new ID is returned in the `X-Conversation-Id` response header and as
 *       `conversation_id` on the final `done`/`cancelled` event; pass it to
 *       `/conversations/{conversationId}/messages` on later turns to continue the same thread
 *       (omit it and every message starts a fresh, context-free conversation).
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [content]
 *             properties:
 *               content:
 *                 type: string
 *                 example: What is the capital of France?
 *     responses:
 *       200:
 *         description: NDJSON stream (see the conversation-scoped endpoint for event types)
 *         headers:
 *           X-Conversation-Id:
 *             description: ID of the newly created conversation
 *             schema:
 *               type: string
 *               format: uuid
 *       400:
 *         description: Message content is required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
/**
 * @openapi
 * /conversations/{conversationId}/messages:
 *   post:
 *     tags: [Messages]
 *     summary: Send a message and receive an AI response
 *     description: |
 *       Sends a user message within a conversation and returns the AI response. No authentication is required.
 *
 *       ## Sending a plain text message
 *
 *       Use `application/json` with a `content` string:
 *
 *       ```js
 *       fetch(`/conversations/${id}/messages`, {
 *         method: 'POST',
 *         headers: {
 *           'Content-Type': 'application/json',
 *         },
 *         body: JSON.stringify({ content: 'What is the capital of France?' }),
 *       })
 *       ```
 *
 *       ## Sending a file or image
 *
 *       Use `multipart/form-data`. Include both `content` (required, the user's prompt) and
 *       `file` (the attachment). **Do not set `Content-Type` manually** — the browser sets it
 *       automatically with the correct boundary when you pass a `FormData` object.
 *
 *       ```js
 *       const form = new FormData()
 *       form.append('content', 'What is in this image?')
 *       form.append('file', fileInput.files[0])   // File object from <input type="file">
 *
 *       fetch(`/conversations/${id}/messages`, {
 *         method: 'POST',
 *         body: form,
 *       })
 *       ```
 *
 *       ## Supported file types
 *
 *       | Type | Accepted formats | How it works |
 *       |------|-----------------|--------------|
 *       | **Image** | `image/jpeg`, `image/png`, `image/gif`, `image/webp` | **Temporarily unavailable** — returns `503`. No working vision model is currently deployed. |
 *       | **PDF** | `application/pdf` | Text is extracted from the PDF and prepended to the prompt as context. |
 *       | **Text** | `text/plain`, `text/csv`, `text/html`, `.md`, `.json`, `.yaml`, `.ts`, `.js`, `.py`, `.sh`, `.log`, `.xml` | File content is injected as context before the user's prompt. |
 *
 *       Maximum file size: **20 MB**
 *
 *       Unsupported file types return a `400` error.
 *
 *       ## File storage
 *
 *       All attachments are uploaded to Cloudinary before the AI processes them.
 *       The returned `message` object includes `attachment_url` (a permanent Cloudinary URL),
 *       `attachment_type`, and `attachment_name` so the frontend can render a preview or download link.
 *
 *       When fetching past messages via `GET /conversations/{id}`, these fields are returned on
 *       every user message that had an attachment. The `content` field always contains the user's
 *       original prompt text — not the embedded file content that was sent to the AI.
 *
 *       ## Model routing
 *
 *       | Condition | Model used |
 *       |-----------|-----------|
 *       | Image attached | `OLLAMA_VISION_MODEL` (self-hosted) |
 *       | No image | `CLAUDE_MODERATE_MODEL` (Claude) |
 *
 *       Every text message goes straight to the same model — there's no per-message complexity
 *       classification step (there used to be; it added an extra round trip to every message
 *       and the smaller "simple" tier routinely produced worse answers than just always using
 *       the moderate model, so it was removed).
 *
 *       ## Streaming response
 *
 *       On success, the response is `200` with `Content-Type: application/x-ndjson` — a stream of
 *       newline-delimited JSON objects, not a single JSON body. Read it with a `fetch` + `ReadableStream`
 *       reader (not `EventSource`, which only supports `GET`), splitting on `\n`:
 *
 *       ```js
 *       const res = await fetch(`/conversations/${id}/messages`, { method: 'POST', ... })
 *       const reader = res.body.getReader()
 *       const decoder = new TextDecoder()
 *       let buffer = ''
 *       while (true) {
 *         const { done, value } = await reader.read()
 *         if (done) break
 *         buffer += decoder.decode(value, { stream: true })
 *         const lines = buffer.split('\n')
 *         buffer = lines.pop()
 *         for (const line of lines) {
 *           if (!line.trim()) continue
 *           const event = JSON.parse(line)
 *           // event.type: 'queued' | 'chunk' | 'done' | 'cancelled' | 'error'
 *         }
 *       }
 *       ```
 *
 *       Five line shapes appear on the stream:
 *       - `{"type":"queued","elapsed_seconds":N}` — sent every 10s while this request is still
 *         waiting its turn (an image attachment routes to the self-hosted vision box, which can
 *         only run one generation at a time — see "Model routing" above) or waiting on its first
 *         token. Stops once generation actually starts; never appears at all if there was nothing
 *         to wait for. Exists so a slow start is distinguishable from a hung connection — it
 *         carries no other information.
 *       - `{"type":"chunk","content":"..."}` — one per generated token/fragment, in order.
 *       - `{"type":"done", conversation_id, message, model_used, tokens_used, used_web_search,
 *         used_knowledge_base, access}` — exactly once, at the end of a successful generation.
 *         `access` carries the same fields the old `X-Access-*` response headers used to
 *         (`tokens_remaining`, `tokens_used`, `total_allowed`, `window_expires_at`) — those
 *         headers are gone, since headers can't be set after the stream has already started.
 *       - `{"type":"cancelled", message?, model_used?, tokens_used?, used_web_search?,
 *         used_knowledge_base?, access}` — sent instead of `"done"` when `POST
 *         /conversations/{conversationId}/cancel` stopped this generation. Same shape as `"done"`,
 *         except `message` (and the other generation fields) are only present if some content had
 *         already streamed before the cancel landed — a cancel with nothing generated yet leaves no
 *         trace, same as if the message had never been sent. When `message` is present, its
 *         `content` has a trailing `\n\n[Response stopped]` appended, so later turns in the
 *         conversation know the cutoff was intentional rather than a truncation bug.
 *       - `{"type":"error","error":"..."}` — generation failed after streaming had already begun,
 *         so the failure can no longer become a clean HTTP status code. This is only possible once
 *         at least one `chunk` line may have already been sent. Failures caught *before* streaming
 *         starts (bad input, missing conversation, unsupported file, Ollama unreachable) still
 *         return a normal JSON error response with the appropriate 4xx/5xx status — see below.
 *
 *       ## No conversation ID?
 *
 *       Use `POST /conversations/messages` instead — it creates a conversation for you and returns its
 *       ID in the `X-Conversation-Id` header and as `conversation_id` on the final event.
 *
 *       ## Cancelling a generation
 *
 *       `POST /conversations/{conversationId}/cancel` stops the in-progress generation for that
 *       conversation (see the dedicated endpoint below) — the open streaming response above ends
 *       with a `"cancelled"` line instead of `"done"`.
 *
 *       ## Auto-titling
 *
 *       If a conversation has no title yet, it is automatically set from the first 50 characters
 *       of the first user message.
 *     security: []
 *     parameters:
 *       - in: path
 *         name: conversationId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [content]
 *             properties:
 *               content:
 *                 type: string
 *                 example: What is the capital of France?
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [content]
 *             properties:
 *               content:
 *                 type: string
 *                 example: What is in this image?
 *                 description: The user's prompt. Always required, even when attaching a file.
 *               file:
 *                 type: string
 *                 format: binary
 *                 description: |
 *                   Optional file attachment. Supported: images (jpeg, png, gif, webp),
 *                   PDFs, Word documents (.docx), and text files (.txt, .md, .csv, .json, .yaml, .ts, .js, .py, etc.).
 *                   Maximum 20 MB.
 *     responses:
 *       200:
 *         description: |
 *           Streamed NDJSON response — see the "Streaming response" section above for the line
 *           shapes and a parsing example. Not a single JSON body, so the schema below describes
 *           the shape of the final `done` line's `message` field, not the HTTP response itself.
 *         content:
 *           application/x-ndjson:
 *             schema:
 *               type: object
 *               description: One of {type:"queued"}, {type:"chunk"}, {type:"done"}, {type:"cancelled"}, or {type:"error"} — see above.
 *               properties:
 *                 type:
 *                   type: string
 *                   enum: [queued, chunk, done, cancelled, error]
 *                 elapsed_seconds:
 *                   type: integer
 *                   description: Present on "queued" lines — seconds elapsed since the request was received.
 *                 content:
 *                   type: string
 *                   description: Present on "chunk" lines — a fragment of the assistant's reply.
 *                 message:
 *                   allOf:
 *                     - $ref: '#/components/schemas/Message'
 *                   description: |
 *                     Present on "done" lines, and on "cancelled" lines if some content had
 *                     already generated before the cancel (its `content` ends with
 *                     "\n\n[Response stopped]" in that case).
 *                 model_used:
 *                   type: string
 *                   example: gpt-oss:120b-cloud
 *                   description: Present on "done" lines, and on "cancelled" lines when `message` is present.
 *                 tokens_used:
 *                   type: integer
 *                   example: 142
 *                   description: Present on "done" lines, and on "cancelled" lines when `message` is present.
 *                 used_web_search:
 *                   type: boolean
 *                   description: Present on "done" lines, and on "cancelled" lines when `message` is present.
 *                 used_knowledge_base:
 *                   type: boolean
 *                   description: Present on "done" lines, and on "cancelled" lines when `message` is present.
 *                 access:
 *                   type: object
 *                   description: Present on "done" and "cancelled" lines — replaces the old X-Access-* headers.
 *                   properties:
 *                     tokens_remaining:
 *                       type: integer
 *                     tokens_used:
 *                       type: integer
 *                     total_allowed:
 *                       type: integer
 *                     window_expires_at:
 *                       type: string
 *                       format: date-time
 *                 error:
 *                   type: string
 *                   description: Present on "error" lines.
 *       400:
 *         description: Message content missing, file too large, or unsupported file type
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       404:
 *         description: Conversation not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
messagesRouter.post(
  ['/messages', '/:conversationId/messages'],
  optionalAuthenticate,
  checkAccess,
  upload.single('file'),
  async (req, res) => {
    // Set once the NDJSON stream has actually started (headers flushed) —
    // after that point, failures can no longer become a clean status-code
    // response and must instead be reported as an error line on the stream.
    let streamStarted = false;
    // Declared here (rather than where it's created, deeper in the try
    // block) so the finally block below can always reach it to unregister,
    // regardless of which return/throw path this request takes.
    let generationController: AbortController | undefined;
    // Hoisted so logging and the finally block see the auto-created ID too.
    let activeConversationId: string | undefined = req.params.conversationId as string | undefined;
    try {
      const startTime = Date.now();
      const content = req.body?.content as string | undefined;

      if (!content || typeof content !== 'string') {
        return res.status(400).json({ error: 'Message content is required' });
      }

      const userId = req.user!.id;
      let conversationId = activeConversationId;

      // No conversation ID supplied (the public/no-login flow keeps no client
      // session): start a fresh conversation. The new ID is returned in the
      // X-Conversation-Id header and in the final stream event so the caller
      // can keep the thread going by passing it back.
      if (!conversationId) {
        const created = await query(
          `INSERT INTO conversations (user_id) VALUES ($1) RETURNING id`,
          [userId],
        );
        conversationId = created.rows[0].id as string;
      }
      activeConversationId = conversationId;

      const convResult = await query(
        `SELECT id FROM conversations WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
        [conversationId, userId],
      );

      if (convResult.rows.length === 0) {
        return res.status(404).json({ error: 'Conversation not found' });
      }

      // Process file attachment if present
      let attachment;
      let attachmentUrl: string | null = null;

      if (req.file) {
        attachment = await processFile(req.file.buffer, req.file.mimetype, req.file.originalname);

        if (attachment.type === 'unsupported') {
          return res.status(400).json({
            error: `Unsupported file type: ${req.file.mimetype}. Supported: images (jpeg, png, gif, webp), PDFs, Word documents (.docx), and text files.`,
          });
        }

        if (attachment.type === 'image') {
          return res.status(503).json({
            error: 'Image attachments are temporarily unavailable. Please describe the image in text instead.',
          });
        }

        // Upload to Cloudinary so the file is accessible in message history
        attachmentUrl = await uploadToCloudinary(req.file.buffer, {
          originalname: req.file.originalname,
          mimetype: req.file.mimetype,
        });

        logger.debug(
          { conversationId, filename: req.file.originalname, type: attachment.type, attachmentUrl },
          'File attachment processed and uploaded',
        );
      }

      // Build the full context content sent to AI (includes extracted text / image label)
      const fullContent = buildMessageContent(content, attachment);

      await query(
        `INSERT INTO messages (conversation_id, role, content, user_prompt, attachment_url, attachment_type, attachment_name)
         VALUES ($1, 'user', $2, $3, $4, $5, $6)`,
        [
          conversationId,
          fullContent,
          content,                                      // original user prompt
          attachmentUrl,                                // Cloudinary URL (null if no file)
          attachment?.type ?? null,
          req.file?.originalname ?? null,
        ],
      );

      const historyResult = await query(
        `SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC`,
        [conversationId],
      );

      const historyRows = historyResult.rows as Array<{ role: 'user' | 'assistant'; content: string }>;

      // Registered now so a POST to /conversations/:id/cancel can abort this
      // generation once it starts — see activeGenerations.ts. Cleared in the
      // finally block below regardless of how this request ends.
      generationController = registerGeneration(conversationId);

      const chatOptions = {
        signal: generationController.signal,
        ...(attachment?.type === 'image' && attachment.base64
          ? { imageBase64: attachment.base64, imageMimeType: attachment.mimeType ?? 'image/jpeg' }
          : {}),
      };

      // Small local models can't reliably know when they need current info, so the
      // decision to search is made deterministically (see shouldSearch) rather than
      // left to the model. Results/matches are injected only into this call's
      // prompt, not persisted to the stored message.
      let usedWebSearch = false;
      let usedKnowledgeBase = false;
      const contextBlocks: string[] = [];

      // No classification step — every routing decision this app made
      // turned out to need the bigger model anyway (see the weather/search
      // cases), and the classify call itself cost an extra round trip on
      // every single message. Text always goes straight to the moderate
      // model; only an image attachment still steps up further.
      const model = (attachment?.type === 'image')
        ? getModelForComplexity('complex')
        : getModelForComplexity('moderate');
      logger.debug(
        { conversationId, model, vision: attachment?.type === 'image' },
        'Message routed',
      );

      // From here on the response is a stream of newline-delimited JSON
      // objects, not a single JSON body: {"type":"chunk","content":"..."}
      // per token, then one {"type":"done", ...} with the full metadata, or
      // {"type":"error", ...} if generation fails after streaming began.
      //
      // Flushed here — before the knowledge-base lookup below, not after it
      // — deliberately. That lookup makes its own Ollama call (an embed,
      // through the self-hosted box's embed queue), so if it were placed
      // before this point, queue contention from someone else's in-flight
      // embed or vision generation would delay it, and therefore delay the
      // client seeing *anything at all* — the client can't tell "queued
      // behind another request" apart from "hung" until some byte arrives.
      // Nothing between here and the validation above can still fail with a
      // different status code, so it's safe to open the connection now.
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no',
        'X-Conversation-Id': conversationId,
      });
      // writeHead() alone doesn't put a single byte on the wire — Node only
      // flushes headers on the first write()/end() call.
      res.flushHeaders();
      streamStarted = true;

      const flightState = getFlightRequestState(historyRows);
      let directFlightReply: string | null = null;
      let usedFlightLookup = false;
      let flightSearchFailed = false;

      if (flightState.kind === 'clarification') {
        directFlightReply = flightState.response;
      } else if (flightState.kind === 'ready') {
        usedFlightLookup = true;
        try {
          const results = await lookupFlightStatus(flightState.query);
          // Nothing tracked right now: also give the model the knowledge base (airline lists, schedules).
          if (results.upcoming.length + results.airborne.length + results.landed.length === 0) {
            const fallback = await queryKnowledgeBase(buildRetrievalQuery(historyRows, content));
            if (fallback.length > 0) {
              usedKnowledgeBase = true;
              contextBlocks.push(
                `[Knowledge base excerpts for reference, use if relevant]\n${formatKnowledgeBaseMatches(fallback)}`,
              );
            }
          }
          contextBlocks.push(
            `[Live flight tracking for the user's route and date. Reply in plain, friendly language: say which flights are about to leave, which are in the air, and which already landed, using the airline names, city names and times given. Never show any codes to the user: no airport codes (LOS, ABV), no airline codes (P4) and no flight numbers (like 7163). Describe each flight by airline name, cities and times only. If a flight is listed as not departed yet, tell the user it is one of the next flights out. If the user asked which airlines fly a route, answer with the airline names. Keep it short. Do not mention missing fares, schedules or other limits unless the user asks about them.]
${formatFlightStatusResults(results)}`,
          );
        } catch (err) {
          logger.error({ err: (err as Error).message, conversationId }, 'Flight status lookup failed');
          flightSearchFailed = true;
          directFlightReply =
            'Live flight data isn’t loading right now. Please try again in a minute.';
        }
      }

      if (flightState.kind === 'not-flight') {
        const kbMatches = await queryKnowledgeBase(buildRetrievalQuery(historyRows, content));
        if (kbMatches.length > 0) {
          usedKnowledgeBase = true;
          contextBlocks.push(
            `[Knowledge base excerpts for reference, use if relevant]\n${formatKnowledgeBaseMatches(kbMatches)}`,
          );
        }

        if (kbMatches.length === 0) {
          contextBlocks.push(KB_EMPTY_NOTICE);
        }
      }

      const truncatedHistory = truncateHistory(historyRows, config.chatHistoryCharBudget);

      let chatHistory: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = truncatedHistory;
      if (contextBlocks.length > 0) {
        const lastMessage = truncatedHistory[truncatedHistory.length - 1];
        chatHistory = [
          ...truncatedHistory.slice(0, -1),
          { ...lastMessage, content: `${lastMessage.content}\n\n${contextBlocks.join('\n\n')}` },
        ];
      }
      chatHistory = [{ role: 'system', content: SYSTEM_PROMPT }, ...chatHistory];

      // Confirmed in production: with concurrency=1 on the self-hosted box's
      // vision queue, a user queued behind someone else's generation sees
      // literally nothing — no bytes at all — until their own turn starts,
      // which on that host can be minutes. Normal (non-vision) chat runs on
      // Ollama's cloud API instead and isn't queued, but can still have a
      // slow start (rate-limit backoff, a large prompt, a network hiccup).
      // Either way this heartbeat doesn't reduce the wait, it just proves the
      // connection is alive while queued/waiting, the same way "3 people
      // ahead of you" beats a spinner with no information at all.
      let hasStartedGenerating = false;
      const queueHeartbeat = setInterval(() => {
        if (!hasStartedGenerating) {
          res.write(
            JSON.stringify({
              type: 'queued',
              elapsed_seconds: Math.round((Date.now() - startTime) / 1000),
            }) + '\n',
          );
        }
      }, 10000);

      let assistantContent: string, tokensUsed: number, cancelled: boolean;
      try {
        if (directFlightReply) {
          assistantContent = directFlightReply;
          tokensUsed = 0;
          cancelled = false;
          hasStartedGenerating = true;
          res.write(JSON.stringify({ type: 'chunk', content: assistantContent }) + '\n');
        } else {
          ({ content: assistantContent, tokensUsed, cancelled } = await chatStream(
            chatHistory,
            model,
            (delta) => {
              hasStartedGenerating = true;
              res.write(JSON.stringify({ type: 'chunk', content: delta }) + '\n');
            },
            chatOptions,
          ));
        }
      } finally {
        clearInterval(queueHeartbeat);
      }
      const modelUsed = model;

      // A cancel with nothing generated yet leaves no trace — same as if the
      // message had never been sent, rather than saving an empty assistant bubble.
      // tokensUsed reflects whatever Ollama had actually processed before the
      // cancel landed (often 0, since a cancel this early usually beats even
      // the prompt eval) — that's what gets charged, not a wall-clock guess.
      if (cancelled && !assistantContent.trim()) {
        await addUsage(userId, tokensUsed);
        const accessState = await getRemainingTokens(userId);
        logger.info({ userId, conversationId, tokensUsed }, 'Message generation cancelled before any content');
        res.write(
          JSON.stringify({
            type: 'cancelled',
            access: {
              tokens_remaining: accessState.tokensRemaining,
              tokens_used: accessState.tokensUsed,
              total_allowed: accessState.totalAllowed,
              window_expires_at: accessState.windowExpiresAt.toISOString(),
            },
          }) + '\n',
        );
        return res.end();
      }

      // A cancelled reply stored verbatim reads as a complete answer that
      // just happens to stop mid-sentence — nothing marks it as intentional.
      // We saw this confuse a later turn firsthand: the model ignored a
      // follow-up instruction and just kept going with the cut-off story
      // instead. Appending this marker to the stored content (not just shown
      // to the user, but sent back as real conversation history on every
      // future turn) tells later turns the cutoff was deliberate.
      const contentToSave = cancelled ? `${assistantContent}\n\n[Response stopped]` : assistantContent;

      const assistantResult = await query(
        `INSERT INTO messages (conversation_id, role, content, model_used, tokens_used)
         VALUES ($1, 'assistant', $2, $3, $4)
         RETURNING id, role, content, model_used, tokens_used, created_at`,
        [conversationId, contentToSave, modelUsed, tokensUsed],
      );

      const assistantMessage = assistantResult.rows[0];

      // Keep the title an up-to-date summary while the conversation is still short;
      // once it's grown past the first 5 messages, leave the title alone.
      const totalMessages = historyRows.length + 1; // + the assistant reply just generated
      if (totalMessages <= 5) {
        // Title generation is a second Ollama call — awaiting it here would
        // tack its full duration onto every response in a new conversation,
        // on top of the main generation that already just happened. It's not
        // needed to show the user their answer, so it runs in the background
        // instead: started now (overlapping with the addUsage/access-state
        // calls below) and left to finish updating the title after this
        // response has already ended.
        const titleMessages = [
          ...historyRows,
          { role: 'assistant' as const, content: contentToSave },
        ].slice(0, 5);
        generateConversationTitle(titleMessages)
          .then((generatedTitle) => {
            const title = generatedTitle ?? content.slice(0, 50) + (content.length > 50 ? '...' : '');
            return query(
              `UPDATE conversations SET title = $1, updated_at = NOW() WHERE id = $2`,
              [title, conversationId],
            );
          })
          .catch((err) => {
            logger.error({ err, conversationId }, 'Background title generation failed');
          });
      } else {
        await query(
          `UPDATE conversations SET updated_at = NOW() WHERE id = $1`,
          [conversationId],
        );
      }

      await addUsage(userId, tokensUsed);

      // Headers are already flushed by this point (streaming started above),
      // so post-generation access state goes in the final stream line
      // instead of the old X-Access-* response headers.
      const accessState = await getRemainingTokens(userId);

      // elapsedSeconds is logged for latency visibility only — it no longer
      // drives billing (see addUsage above), just tokensUsed does.
      const elapsedSeconds = (Date.now() - startTime) / 1000;
      logger.info(
        {
          userId,
          conversationId,
          model: modelUsed,
          tokensUsed,
          elapsedSeconds,
          usedWebSearch,
          usedKnowledgeBase,
          usedFlightLookup,
          cancelled,
        },
        cancelled ? 'Message generation cancelled (partial content kept)' : 'Message processed',
      );

      recordInteraction({
        conversationId,
        channel: 'web',
        userKey: webUserKey(req),
        question: content,
        reply: assistantContent,
        responseTimeMs: Date.now() - startTime,
        cancelled,
        forceFallback: flightSearchFailed,
        usedKnowledgeBase,
        usedWakanowSearch: usedFlightLookup,
        tokensUsed,
      });

      res.write(
        JSON.stringify({
          type: cancelled ? 'cancelled' : 'done',
          conversation_id: conversationId,
          message: assistantMessage,
          model_used: modelUsed,
          tokens_used: tokensUsed,
          used_web_search: usedWebSearch,
          used_knowledge_base: usedKnowledgeBase,
          used_flight_lookup: usedFlightLookup,
          access: {
            tokens_remaining: accessState.tokensRemaining,
            tokens_used: accessState.tokensUsed,
            total_allowed: accessState.totalAllowed,
            window_expires_at: accessState.windowExpiresAt.toISOString(),
          },
        }) + '\n',
      );
      return res.end();
    } catch (err) {
      // Once the stream has started, headers are already sent — a failure
      // can no longer become a clean status-code response, only an error
      // line on the still-open connection.
      if (streamStarted) {
        // Rare edge case: a cancel that lands before Ollama's response body
        // even arrives throws instead of resolving gracefully (chatStream's
        // graceful-cancel handling only covers the read loop). Still worth
        // reporting as a cancellation rather than a generic error.
        if (generationController?.signal.aborted) {
          logger.info(
            { conversationId: activeConversationId, userId: req.user?.id },
            'Message generation cancelled before streaming began',
          );
          res.write(JSON.stringify({ type: 'cancelled' }) + '\n');
          return res.end();
        }
        logger.error(
          {
            err: { message: (err as Error).message, stack: (err as Error).stack },
            conversationId: activeConversationId,
            userId: req.user?.id,
          },
          'POST /conversations/:conversationId/messages error mid-stream',
        );
        res.write(JSON.stringify({ type: 'error', error: 'Internal server error' }) + '\n');
        return res.end();
      }

      if ((err as NodeJS.ErrnoException).message?.includes('File too large')) {
        return res.status(400).json({ error: 'File too large. Maximum size is 20 MB.' });
      }
      if (err instanceof ClaudeUnavailableError) {
        logger.error(
          { err: { message: err.message }, conversationId: activeConversationId, userId: req.user?.id },
          'POST /conversations/:conversationId/messages: Claude unavailable',
        );
        return res.status(503).json({ error: 'AI service is temporarily unavailable. Please try again shortly.' });
      }
     logger.error(
          {
            err: {
              message: (err as Error).message,
              stack: (err as Error).stack,
            },
            conversationId: activeConversationId,
            userId: req.user?.id,
          },
          'POST /conversations/:conversationId/messages error',
        );
      return res.status(500).json({ error: 'Internal server error' });
    } finally {
      if (generationController) {
        unregisterGeneration(activeConversationId as string, generationController);
      }
    }
  },
);

/**
 * @openapi
 * /conversations/{conversationId}/cancel:
 *   post:
 *     tags: [Messages]
 *     summary: Cancel an in-progress message generation
 *     description: |
 *       Stops the assistant's response to this conversation's most recent message, if it's still
 *       generating. Whatever content had already streamed is saved as the assistant's message
 *       (matching "stop generating" in most chat products), with a trailing `\n\n[Response
 *       stopped]` appended so later turns in the conversation know the cutoff was intentional
 *       rather than a truncation bug — unless nothing had generated yet, in which case no message
 *       is saved at all. The open streaming response for that message (see `POST
 *       /conversations/{conversationId}/messages`) ends with a `{"type":"cancelled",...}` line
 *       instead of `"done"`.
 *
 *       No-op-safe to call when nothing is in flight (e.g. it already finished) — returns 404
 *       rather than an error.
 *     security: []
 *     parameters:
 *       - in: path
 *         name: conversationId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       204:
 *         description: Generation cancelled
 *       404:
 *         description: Conversation not found, or nothing is currently generating for it
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
messagesRouter.post('/:conversationId/cancel', optionalAuthenticate, async (req, res) => {
  try {
    const userId = req.user!.id;
    const conversationId = req.params.conversationId as string;

    const convResult = await query(
      `SELECT id FROM conversations WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [conversationId, userId],
    );

    if (convResult.rows.length === 0) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    const cancelled = cancelGeneration(conversationId);
    if (!cancelled) {
      return res.status(404).json({ error: 'No message is currently generating for this conversation' });
    }

    logger.info({ conversationId, userId }, 'Message generation cancel requested');
    return res.status(204).send();
  } catch (err) {
    logger.error({ err, conversationId: req.params.conversationId }, 'POST /conversations/:conversationId/cancel error');
    return res.status(500).json({ error: 'Internal server error' });
  }
});
