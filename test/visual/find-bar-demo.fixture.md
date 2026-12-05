# Find bar — try it

Press **⌘F**. The bar floats into the top right and the document does not move.

- `Enter` / `⇧Enter` step through matches, `⌘G` / `⇧⌘G` too
- The counter reads `3/17` — position, then total. Over 999 it shows `999+`
- `Aa` match case, `ab` whole word, `.*` regular expression
- The chevron on the left opens replace; `⌥⌘F` opens straight into it
- `Esc` closes and puts the caret back in the text

Search for **the** and watch the three tiers of colour: every match gets a soft
amber, the current one gets a deeper amber with a ring around it, and
==this highlighted phrase== keeps its own paler honey so content highlights
never get confused with search hits.

Try a search that finds nothing — the field turns red and reads *No results*.
Turn on `.*` and type `(unclosed` — it reads *Bad pattern* instead of silently
matching nothing.

## Some text to search through

The pilot ran for three weeks in the dry season. Enumerators covered twenty-two
villages, and the response rate held above 91% across all of them. The tablet
sync failed twice; both times the backup ran overnight.

Whether the attrition in Ward 4 is seasonal or a sampling artefact is still
open. How much of the effect is driven by the reminder SMS is the other
question. Whether we can shorten the consent script without losing
comprehension is the third.
