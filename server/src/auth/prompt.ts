// The text a user copies into their AI agent (Claude, ChatGPT, Gemini) to have it set reemail up.
// Kept in one function so the wording can be replaced without touching anything else. The guide at
// /api/agent-guide carries the detail (how to exchange the token, the setup steps, the rules).

export function setupPrompt(url: string, token: string, expiresAt: number): string {
  return [
    'Help me add my mail accounts to my reemail server.',
    '',
    `First, read ${url}/api/agent-guide and follow its instructions. It explains how to exchange the token below at ${url}/api/auth/token.`,
    '',
    `Server: ${url}`,
    `One-time token: ${token}`,
    `Expires: ${new Date(expiresAt).toISOString()}`,
    '',
    'Ask me for each account\'s password when you need it, and never repeat a password or the token back to me.',
  ].join('\n');
}
