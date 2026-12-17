import type { Child } from "hono/jsx";

/**
 * Slides in a row the reader scrolls through, one `li` each. It is the markup
 * and classes that islands/carousel.ts looks for: a `section.carousel`, a
 * focusable `ul.carousel-track`, and a `.carousel-controls` drawn hidden with
 * buttons marked `data-carousel="previous|next"`.
 *
 * It works with no script: the row scrolls sideways, by touch, trackpad or
 * the arrow keys once it has focus, and stops on each slide. The islands
 * bundle adds the buttons, which the page draws hidden so a reader without
 * the script never meets buttons that do nothing. One slide needs neither
 * and gets no controls; no slides draws nothing.
 *
 * `className` adds to `carousel`, for a caller that sizes or floats it.
 */
export function Carousel({
  label,
  previous,
  next,
  slides,
  className,
}: {
  /** The section's aria-label: what the slides are. */
  label: string;
  /** The text of the button that moves towards the start of the row. */
  previous: string;
  /** The text of the button that moves towards the end of the row. */
  next: string;
  slides: readonly Child[];
  className?: string;
}) {
  if (slides.length === 0) return null;
  return (
    <section class={className === undefined ? "carousel" : `carousel ${className}`} aria-label={label}>
      <ul class="carousel-track" tabindex={0}>
        {slides.map((slide) => (
          <li>{slide}</li>
        ))}
      </ul>
      {slides.length > 1 && (
        <div class="carousel-controls" hidden>
          <button type="button" class="outlined" data-carousel="previous">
            {previous}
          </button>
          <button type="button" class="outlined" data-carousel="next">
            {next}
          </button>
        </div>
      )}
    </section>
  );
}
