// Subject prefixes: replies ("Re:", "Aw:", "Sv:" ...) and forwards ("Fwd:", "WG:" ...), in the languages
// mail clients commonly use. Used to thread replies that lack In-Reply-To/References headers.

const REPLY = String.raw`re|aw|sv|svar|antw|vs|odp|res|rif|ynt|回复|答复|回覆|απ`;
const FORWARD = String.raw`fwd?|wg|tr|rv|enc|doorst|vb|转发|轉寄`;
const COUNTER = String.raw`(?:\[\d+\]|\(\d+\))?`;

const REPLY_PREFIX = new RegExp(String.raw`^\s*(?:${REPLY})\s*${COUNTER}\s*[:：]`, 'i');
const FORWARD_PREFIX = new RegExp(String.raw`^\s*(?:${FORWARD})\s*${COUNTER}\s*[:：]`, 'i');
const ANY_PREFIXES = new RegExp(String.raw`^(?:\s*(?:${REPLY}|${FORWARD})\s*${COUNTER}\s*[:：])+`, 'i');

export function hasReplyPrefix(subject: string): boolean {
  return REPLY_PREFIX.test(subject);
}

export function hasForwardPrefix(subject: string): boolean {
  return FORWARD_PREFIX.test(subject);
}

/** The subject with reply and forward prefixes stripped, whitespace collapsed and case folded. */
export function normaliseSubject(subject: string): string {
  return subject.replace(ANY_PREFIXES, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** The subject for a reply: unchanged when it already starts with a reply prefix, else "Re: " in front. */
export function replySubject(subject: string): string {
  return hasReplyPrefix(subject) ? subject : 'Re: ' + subject;
}
