import type { Messages } from "../../messages/index.js";
import { Carousel } from "./carousel.js";

/** A photograph to show, with what it shows and whose it is. */
export interface Photo {
  src: string;
  /** What the photo shows, for anyone who cannot see it. */
  alt: string;
  width: number;
  height: number;
  /** Who took it. */
  credit: string;
  licence: { name: string; url: string };
}

/**
 * Photographs in a row the reader scrolls through, each at one height and
 * its own width, so a portrait photo is never cropped to a landscape frame
 * (/design/imagery). Each carries its credit and licence beneath it.
 *
 * It works with no script: the row scrolls sideways, by touch, trackpad or
 * the arrow keys once it has focus, and stops on each photo. The islands
 * bundle (islands/carousel.ts) adds Previous and Next, which the page draws
 * hidden so a reader without the script never meets buttons that do
 * nothing. One photo needs neither.
 *
 * No photos draws nothing: a page with none has no gap to announce. The
 * markup is the generic {@link Carousel}'s.
 */
export function PhotoCarousel({ m, photos }: { m: Messages; photos: readonly Photo[] }) {
  const c = m.photos;
  return (
    <Carousel
      label={c.label}
      previous={c.previous}
      next={c.next}
      slides={photos.map((photo, i) => (
        <figure>
          <img
            src={photo.src}
            alt={photo.alt}
            width={photo.width}
            height={photo.height}
            loading={i === 0 ? undefined : "lazy"}
            decoding="async"
          />
          <figcaption class="meta">
            {c.credit(photo.credit)}, <a href={photo.licence.url}>{photo.licence.name}</a>
          </figcaption>
        </figure>
      ))}
    />
  );
}
