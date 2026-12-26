const GENERIC_TITLE = /^(?:第[零〇一二两三四五六七八九十百\d]+幕|序幕|开场|当前剧情)$/;
const GENERATED_SUFFIX = /\s*(?:·|•|\||-|—|–)\s*(?:第[零〇一二两三四五六七八九十百\d]+幕|序幕|开场|当前剧情)\s*$/;

export function displayStoryTitle(raw: unknown): string {
  const title = String(raw ?? '').trim().replace(GENERATED_SUFFIX, '').trim();
  return GENERIC_TITLE.test(title) ? '' : title;
}
