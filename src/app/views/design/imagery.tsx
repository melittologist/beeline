import { DesignPage, DoDont, OpenQuestion } from "./shell.js";

export function DesignImagery() {
  return (
    <DesignPage
      current="/design/imagery"
      title="Imagery"
      lede="Very little, so far — and most of the photographs that are coming belong to other people."
    >
      <h2>What the product shows today</h2>
      <p>
        A volunteer's iNaturalist avatar in the account menu, at 1.75rem, circular, cropped to fill, and with an empty{" "}
        <code>alt</code> because the button beside it already says whose account it is. When there is no avatar, an
        outline person icon takes its place rather than initials or a generated shape.
      </p>
      <p>
        A program's own photographs, on its page and nowhere else: its people in the field, its bees, its ground. A
        program page is where someone learns what the program is, so there they say something; they are drawn as a{" "}
        <a href="/design/components">photo carousel</a>, each with its credit and licence, and added the way an atlas
        mark is, as files with a table entry (<code>src/app/program-photos.ts</code>). Before a photograph goes in, its
        metadata is stripped, since a phone records where every photo was taken and the repository is public.
      </p>
      <p>
        There is no photography in the design otherwise — no hero images, no illustration, no stock. This is a working
        tool, and a photograph on a page whose job is "here is what needs fixing" is noise.
      </p>

      <h2>Photos of pinned specimens</h2>
      <p>
        A specimen's page shows the photos volunteers posted of it on iNaturalist, as small thumbnails, each linked to
        its observation there and carrying iNaturalist's credit line, which names the photographer and the licence
        (Peter, 2026-12-12). Every photo is shown whatever its licence, including all rights reserved: the pages are
        for signed-in members, the photo stays on iNaturalist's own servers and is never copied here, and the credit
        and the link to the observation travel with it. The browser loads them from iNaturalist's static host and its
        open-data bucket, the two hosts the image policy allows. They are never shown on Identify specimens, where a
        link to the photo's observation would put the community identification one click from a volunteer naming
        their own bee.
      </p>

      <h2>What is coming</h2>
      <p>
        <strong>Observation photographs</strong> from iNaturalist — mostly the floral host — would help a volunteer
        confirm they are looking at the right sample. Later, <strong>specimen photographs</strong> attached to
        determinations, which is how a taxonomist shows what they actually saw.
      </p>
      <p>
        The design constraints are easy: full-width inside their container, never cropped to a fixed aspect that cuts
        the subject, never the primary content of a row, and never load-blocking. The hard part is not visual.
      </p>

      <OpenQuestion bead="beeline-2c3.15">
        <p>
          Photographs of a floral host belong to the volunteers who took them, licensed on iNaturalist under terms that
          vary per photo and per user. The rule above settles it for photos of pinned specimens only. Before a screen
          shows a host photograph we still need to know whether the same rule is right for it.
        </p>
      </OpenQuestion>

      <DoDont
        dos={[
          "Give a decorative image an empty alt when adjacent text already names it.",
          "Let images size to their container rather than to a fixed pixel width.",
          "Show an iNaturalist photo with its credit line and a link to its observation, whatever its licence.",
          "Settle licence and attribution before design.",
        ]}
        donts={[
          "Don't add photography for atmosphere to a page whose job is work; a program's page is the one place for it.",
          "Don't crop a specimen or a host to a decorative aspect ratio.",
          "Don't show a photograph you cannot attribute.",
          "Don't show a photo of a pinned specimen, or a link to its observation, on Identify specimens.",
        ]}
      />
    </DesignPage>
  );
}
