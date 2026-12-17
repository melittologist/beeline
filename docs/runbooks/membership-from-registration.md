# Setting memberships from registrations

The nightly `ideal-logic-registrants` job can set a membership for each person linked to an Ideal Logic registration who has none, from the registration's home address and atlas answer. How it decides is in [the Ideal Logic notes](../architecture/ideal-logic.md#membership-from-the-registration). It is off until `MEMBERSHIP_FROM_REGISTRATION` is set.

1. **Set `MEMBERSHIP_FROM_REGISTRATION=dry-run`** (a Fly secret) and restart. It writes nothing. A value other than `off`, `dry-run` or `on` stops the app at boot.
2. **Read the next 1am run's detail** on `/jobs`: for example "memberships: 12 would be set (OBA 7, WaBA 3, MM 2), 4 left for staff (address and answer disagree), 1 ambiguous". "Left for staff" are people whose address and answer name different atlases; "ambiguous" are people with several answers and no address atlas, or whose registrations disagree.
3. **Set `MEMBERSHIP_FROM_REGISTRATION=on`** when the counts look right. The next night each one is written to the overlay and the change log as "Beeline nightly (Ideal Logic)", and the detail reads "set" in place of "would be set".
4. **Setting it back to `off`** stops further writes. Memberships already set stay, and staff change one on the person's page like any other.

Run before the announcements step the same night, so a person given a membership qualifies for the announcements group at once.
