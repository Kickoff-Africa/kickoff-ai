import { logger } from '../config/logger';
import { queryKnowledgeBase, formatKnowledgeBaseMatches, buildRetrievalQuery } from './knowledgeBase';
import { formatFlightStatusResults, getFlightRequestState, lookupFlightStatus } from './flightStatus';

export type Grounding = {
  /** Context to append to the user's latest message, in order. */
  contextBlocks: string[];
  /** When set, send this reply as-is and skip the model (clarifying question, or lookup failure). */
  directReply: string | null;
  usedKnowledgeBase: boolean;
  usedFlightLookup: boolean;
  flightSearchFailed: boolean;
};

const kbBlock = (matches: Awaited<ReturnType<typeof queryKnowledgeBase>>): string =>
  `[Knowledge base excerpts for reference, use if relevant]\n${formatKnowledgeBaseMatches(matches)}`;

/**
 * Decides what a reply should be grounded in: a live flight lookup when the
 * user is asking about a flight, otherwise the knowledge base. Shared by the
 * web chat and WhatsApp so both behave the same.
 */
export async function buildGrounding(
  historyRows: Array<{ role: 'user' | 'assistant'; content: string }>,
  content: string,
  conversationId: string,
  kbEmptyNotice: string,
): Promise<Grounding> {
  const out: Grounding = {
    contextBlocks: [], directReply: null, usedKnowledgeBase: false, usedFlightLookup: false, flightSearchFailed: false,
  };
  const flightState = getFlightRequestState(historyRows);

  if (flightState.kind === 'clarification') {
    out.directReply = flightState.response;
  } else if (flightState.kind === 'ready') {
    out.usedFlightLookup = true;
    try {
      const results = await lookupFlightStatus(flightState.query);
      // Nothing tracked right now: also give the model the knowledge base (airline lists, schedules).
      if (results.upcoming.length + results.airborne.length + results.landed.length === 0) {
        const fallback = await queryKnowledgeBase(buildRetrievalQuery(historyRows, content));
        if (fallback.length > 0) {
          out.usedKnowledgeBase = true;
          out.contextBlocks.push(kbBlock(fallback));
        }
      }
      out.contextBlocks.push(
        `[Live flight tracking for the user's route and date. Reply in plain, friendly language: say which flights are about to leave, which are in the air, and which already landed, using the airline names, city names and times given. Never show any codes to the user: no airport codes (LOS, ABV), no airline codes (P4) and no flight numbers (like 7163). Describe each flight by airline name, cities and times only. If a flight is listed as not departed yet, tell the user it is one of the next flights out. If the user asked which airlines fly a route, answer with the airline names. Keep it short. Do not mention missing fares, schedules or other limits unless the user asks about them.]
${formatFlightStatusResults(results)}`,
      );
    } catch (err) {
      logger.error({ err: (err as Error).message, conversationId }, 'Flight status lookup failed');
      out.flightSearchFailed = true;
      out.directReply = 'Live flight data isn’t loading right now. Please try again in a minute.';
    }
  }

  if (flightState.kind === 'not-flight') {
    const kbMatches = await queryKnowledgeBase(buildRetrievalQuery(historyRows, content));
    if (kbMatches.length > 0) {
      out.usedKnowledgeBase = true;
      out.contextBlocks.push(kbBlock(kbMatches));
    } else {
      out.contextBlocks.push(kbEmptyNotice);
    }
  }
  return out;
}
