import { logger } from '../config/logger';
import { queryKnowledgeBase, formatKnowledgeBaseMatches, buildRetrievalQuery } from './knowledgeBase';
import { addDaysToDate, formatFlightStatusResults, getFlightRequestState, lookupFlightStatus } from './flightStatus';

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
      const { days, historyCapped, ...single } = flightState.query;
      if (days) {
        // Several days of history: one lookup per day, summarised together.
        const perDay = await Promise.all(days.map((day) => lookupFlightStatus({ ...single, date: day })));
        const total = perDay.reduce((n, r) => n + r.upcoming.length + r.airborne.length + r.landed.length, 0);
        if (total === 0) {
          const fallback = await queryKnowledgeBase(buildRetrievalQuery(historyRows, content));
          if (fallback.length > 0) {
            out.usedKnowledgeBase = true;
            out.contextBlocks.push(kbBlock(fallback));
          }
        }
        out.contextBlocks.push(
          `[Flight history for the user's question, one section per day, oldest first (Lagos time). Summarise it in plain, friendly language: which airlines flew it, on which days, and typical departure times, noting days with nothing tracked. Never show codes: no airport codes, airline codes or flight numbers. This is tracking history only. It has no scheduled times, delays or cancellations, so do not say any flight was late, on time or cancelled.${historyCapped ? ` Tell the user you can only look back ${days.length} days at a time.` : ''} Keep it short.]
${perDay.map((r) => formatFlightStatusResults(r)).join('\n\n')}`,
        );
        return out;
      }
      let results = await lookupFlightStatus(flightState.query);
      // A future day has no schedule: if today shows nothing either, the latest known day is yesterday.
      if (flightState.query.asked && results.upcoming.length + results.airborne.length + results.landed.length === 0) {
        results = await lookupFlightStatus({ ...flightState.query, date: addDaysToDate(flightState.query.date, -1) });
      }
      // Nothing tracked right now: also give the model the knowledge base (airline lists, schedules).
      if (results.upcoming.length + results.airborne.length + results.landed.length === 0) {
        const fallback = await queryKnowledgeBase(buildRetrievalQuery(historyRows, content));
        if (fallback.length > 0) {
          out.usedKnowledgeBase = true;
          out.contextBlocks.push(kbBlock(fallback));
        }
      }
      out.contextBlocks.push(
        `[Live flight tracking for the user's route and date. Reply in plain, friendly language: say which flights are about to leave, which are in the air, and which already landed, using the airline names, city names and times given. Never show any codes to the user: no airport codes (LOS, ABV), no airline codes (P4) and no flight numbers (like 7163). Describe each flight by airline name, cities and times only. If a flight is listed as not departed yet, tell the user it is one of the next flights out. Always include the times given (when each flight left or landed): for several flights, group them by destination or airline and list the times, for example 'Air Peace: 8:15 AM, 11:40 AM'. If the user asked which airlines fly a route, name the airlines and still give their times. Keep it tidy, not wordy. Do not mention missing fares, schedules or other limits unless the user asks about them. If the data says NO SCHEDULE for a day, start by saying plainly that you do not have that day's schedule, then give only the latest known flights listed (never add others from the knowledge base or your own memory) as a guide (say which day they are from, in words like 'today' or 'yesterday'), keep their times in the answer (they show what the day usually looks like), say times can differ and should be confirmed, and do not present them as that day's flights. If the data is for a past day, speak in the past tense and name that day.]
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
