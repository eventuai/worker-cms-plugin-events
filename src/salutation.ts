/** Legacy Eventuai salutation labels (config/liquidjs.mjs). Keep worker-rsvp's copy in sync. */
const EN: Record<string, string> = { dr: 'Dr.', miss: 'Miss.', mr: 'Mr.', mrs: 'Mrs.', ms: 'Ms.', prof: 'Prof.' };
const ZH: Record<string, string> = { dr: '博士', mr: '先生', mrs: '夫人', ms: '女士', miss: '小姐', prof: '教授' };

/** Translates a stored prefix (`mr`, `Mr.`, …); custom titles pass through unchanged. */
export function salutation(prefix: string, language: string): string {
  const key = prefix.trim().toLowerCase().replace(/\.$/, '');
  return (language.toLowerCase().startsWith('zh') ? ZH : EN)[key] ?? prefix;
}
