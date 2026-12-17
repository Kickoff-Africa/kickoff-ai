import crypto from 'crypto';
import type { Request } from 'express';
import { config } from '../config/env';
import { query } from '../config/database';
import { logger } from '../config/logger';

export const ENQUIRY_CATEGORIES = [
  'Flight information',
  'Lost & found',
  'Baggage',
  'Parking & transport',
  'Facilities & cleanliness',
  'Special assistance',
  'Security screening',
  'Staff conduct',
  'Charges & refunds',
  'Other',
] as const;

export type EnquiryCategory = (typeof ENQUIRY_CATEGORIES)[number];
export type ResponseStatus = 'successful' | 'fallback' | 'cancelled';

// Listed most-specific first: ties on keyword score go to the earlier entry,
// so "parking fee" lands in Parking & transport and "baggage fee" in Charges & refunds,
// not in the broad Flight information bucket.
const CATEGORY_PATTERNS: Array<[Exclude<EnquiryCategory, 'Other'>, RegExp]> = [
  ['Lost & found', /\b(lost|misplaced|left behind|left my|forgot(?:ten)?|missing (?:item|bag|phone|wallet|passport)|lost and found|found (?:a|an|my))\b/gi],
  ['Special assistance', /\b(wheelchair|disabled|disability|special assistance|elderly|pregnant|unaccompanied|mobility|blind|deaf|assistance|assist me)\b/gi],
  ['Staff conduct', /\b(rude|misconduct|bribe|bribery|harass\w*|extort\w*|unprofessional|mistreat\w*|insult\w*|staff behaviou?r|officer behaviou?r)\b/gi],
  ['Baggage', /\b(baggage|luggage|bags?|suitcases?|carry[- ]?on|hand luggage|overweight|checked bag|trolleys?)\b/gi],
  ['Security screening', /\b(security|screening|scanners?|x[- ]?ray|prohibited|restricted items?|liquids?|checkpoint|customs|immigration|pat[- ]?down)\b/gi],
  ['Parking & transport', /\b(parking|car park|taxis?|shuttle|bus(?:es)?|transport|pick[- ]?up|drop[- ]?off|uber|bolt|ride|train|rail)\b/gi],
  ['Charges & refunds', /\b(refunds?|charges?|charged|fees?|levy|levies|tax(?:es)?|fines?|penalt(?:y|ies)|compensation|reimburse\w*|overcharg\w*|payment)\b/gi],
  ['Facilities & cleanliness', /\b(toilets?|restrooms?|washrooms?|clean\w*|dirty|wi-?fi|charging|lounge|escalators?|elevators?|lifts?|air[- ]?condition\w*|seating|prayer|facilit(?:y|ies)|restaurants?|food|water)\b/gi],
  ['Flight information', /\b(flights?|fares?|tickets?|schedules?|departures?|arrivals?|delay\w*|cancel\w*|boarding|gate|terminal|airlines?|book(?:ing)?|check[- ]?in|routes?|status|airport)\b/gi],
];

export function classifyEnquiry(text: string): EnquiryCategory {
  let best: EnquiryCategory = 'Other';
  let bestScore = 0;
  for (const [category, pattern] of CATEGORY_PATTERNS) {
    const score = text.match(pattern)?.length ?? 0;
    if (score > bestScore) {
      best = category;
      bestScore = score;
    }
  }
  return best;
}

// The system prompt tells the model to answer "I don't have that information"
// when the knowledge base can't ground an answer; the flight search path also
// sends a fixed "couldn't confirm" reply when flight tracking fails. Both count as fallbacks.
const FALLBACK_PATTERNS = [
  /\bI (?:don'?t|do not) (?:know|have)\b/i,
  /\b(?:don'?t|do not) have (?:that|this|the|any) (?:information|details|data)\b/i,
  /\bI (?:can(?:no|')t|could(?:n'?t| not)|am unable to) (?:verify|confirm|find|retrieve|help with)\b/i,
  /\bnot (?:available )?in (?:my|the) knowledge base\b/i,
];

export function isFallbackResponse(reply: string): boolean {
  return FALLBACK_PATTERNS.some((pattern) => pattern.test(reply));
}

function hmac(value: string): string {
  return crypto.createHmac('sha256', config.jwtSecret).update(value).digest('hex').slice(0, 32);
}

// The public chat attributes every anonymous visitor to one shared guest user,
// so user_id can't count unique people. Anonymous visitors are keyed by an
// HMAC of their IP instead (not reversible, never exposed by any endpoint).
export function webUserKey(req: Request): string {
  if (req.user && req.user.jti !== 'guest') return `u:${req.user.id}`;
  return `ip:${hmac(req.ip ?? 'unknown')}`;
}

export function whatsappUserKey(phoneNumber: string): string {
  return `wa:${hmac(phoneNumber)}`;
}

// Best-effort removal of contact details before the question is stored.
function scrubQuestion(text: string): string {
  return text
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[email]')
    .replace(/\+?\d[\d\s().-]{7,}\d/g, '[number]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

export type InteractionRecord = {
  conversationId: string;
  channel: 'web' | 'whatsapp';
  userKey: string;
  question: string;
  reply: string;
  responseTimeMs: number;
  cancelled?: boolean;
  forceFallback?: boolean;
  usedKnowledgeBase?: boolean;
  usedWakanowSearch?: boolean;
  tokensUsed?: number;
};

// Fire-and-forget: analytics must never fail or slow a chat response.
export function recordInteraction(record: InteractionRecord): void {
  const status: ResponseStatus = record.cancelled
    ? 'cancelled'
    : record.forceFallback || isFallbackResponse(record.reply)
      ? 'fallback'
      : 'successful';

  query(
    `INSERT INTO ai_interactions
       (conversation_id, channel, user_key, category, response_status, response_time_ms,
        question, used_knowledge_base, used_wakanow_search, tokens_used)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      record.conversationId,
      record.channel,
      record.userKey,
      classifyEnquiry(record.question),
      status,
      Math.max(0, Math.round(record.responseTimeMs)),
      scrubQuestion(record.question),
      record.usedKnowledgeBase ?? false,
      record.usedWakanowSearch ?? false,
      record.tokensUsed ?? 0,
    ],
  ).catch((err) => {
    logger.error({ err: (err as Error).message, conversationId: record.conversationId }, 'Failed to record AI interaction');
  });
}
