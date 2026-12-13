/**
 * iNaturalist photos of pinned specimens (beeline-xydp). The API gives each photo's address at its square size, which
 * is too small to look at; every size lives beside it under the same name.
 */

/** The hosts iNaturalist serves photos from, which the image policy allows (security-headers.ts): all-rights-reserved ones from the first, openly licensed ones from the second. */
export const INAT_PHOTO_HOSTS = ["static.inaturalist.org", "inaturalist-open-data.s3.amazonaws.com"] as const;

/**
 * A photo's thumbnail: the `small` size where the address ends in `/square.<extension>`, with or without a query
 * string after it (`/square.jpg?1234`), else the address as given.
 */
export function inatThumbnailUrl(url: string): string {
  return url.replace(/\/square\.(jpe?g|png|gif|webp)(\?[^#]*)?$/i, "/small.$1$2");
}

/** Whether the image policy lets a browser load this address: https, on one of iNaturalist's photo hosts. */
export function inatPhotoLoadable(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && (INAT_PHOTO_HOSTS as readonly string[]).includes(parsed.hostname);
  } catch {
    return false;
  }
}
