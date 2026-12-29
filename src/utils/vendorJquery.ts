/**
 * Pinned jQuery source for the experimental opaque Card Stage facade only.
 * Vite inlines the installed MIT bundle as text; nothing is fetched at runtime.
 */
import jqueryMinSource from 'jquery/dist/jquery.min.js?raw';

export const CARD_STAGE_VENDOR_JQUERY_VERSION = '3.7.1';
export const CARD_STAGE_VENDOR_JQUERY_SHA256 = 'fc9a93dd241f6b045cbff0481cf4e1901becd0e12fb45166a8f17f95823f0b1a';

export function getVendorJquerySource(): string {
  if (typeof jqueryMinSource !== 'string' || jqueryMinSource.length === 0) {
    throw new Error('pinned card stage vendor jQuery source is unavailable');
  }
  return jqueryMinSource;
}
