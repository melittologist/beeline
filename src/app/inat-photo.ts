/**
 * iNaturalist photos of pinned specimens (beeline-xydp). The API gives each photo's address at its square size, which
 * is too small to look at; every size lives beside it under the same name.
 */

/** A photo's thumbnail: the `small` size where the address ends in `/square.<extension>`, else the address as given. */
export function inatThumbnailUrl(url: string): string {
  return url.replace(/\/square\.(jpe?g|png|gif|webp)$/i, "/small.$1");
}
