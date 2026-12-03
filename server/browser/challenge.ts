export const googleSearchChallengeMessage = 'Google Search is still asking for human verification. Outpost is paused. If you were trying to open Drive, enter https://drive.google.com/ in the address bar. You can also close this tab or stop the task.';

export function isGoogleSearchChallenge(url: string): boolean {
  const page = URL.parse(url);
  return Boolean(page && (page.origin === 'https://www.google.com' || page.origin === 'https://google.com') &&
    (page.pathname === '/sorry' || page.pathname.startsWith('/sorry/')));
}
