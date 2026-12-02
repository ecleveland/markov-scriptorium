# 0036 The CSV tag cell format

**Status:** accepted (2026-12-02)

Resolves [VEG-614]. Extends [ADR 0023](0023-backups-and-export.md), which defined
the CSV export, and [ADR 0013](0013-csv-import-onboarding.md), which defined the
import.

[VEG-614]: https://linear.app/cleveland-family-enterprises/issue/VEG-614

---

## Context

The Muniment Room's CSV export writes the Manabox columns plus Location, Notes,
Tags, Acquired at and Price paid. Until VEG-614 the import pipeline read none of
them, so a round trip lost each lot's Volume, notes, tags and cost basis.

The PR #35 review left two questions open. The export joined tags with `;` and
did not escape a `;` inside a tag. And it did not decide whether a cell starting
with `=` or `+` should be prefixed to stop a spreadsheet from treating it as a
formula.

## Decision

The tag cell is defined once, by `join_tags` and `split_tags` in
`backend/src/scriptorium/onboarding/csv_import.py`, and the export imports
`join_tags` from there. Tags are joined with `;`. Inside a tag a backslash is
written `\\` and a semicolon is written `\;`. The parser reverses that, strips
each piece, drops empty pieces, and reads an empty cell as no tags. Nothing in
the app validates tags, so a tag may contain either character, and the format
has to carry it.

Cells are not prefixed when they start with `=` or `+`. The file is a round trip
and interchange format, not a spreadsheet report. A prefix would alter real data
on re-import, and the card `+2 Mace` is one example. Manabox and Archidekt would
not strip it either. The person opening the file exported it themselves.

- The five columns are read by header name, case-insensitive and trimmed, from
  any source format.
- Each is absent as `None` when its column is missing or its cell is blank.
- No validation is applied to the date or price text, matching the inscribe
  endpoint, which stores them as given.

## Alternatives

- Forbid `;` in tags at the API. Rejected because existing tags carry no such
  rule and a migration would have to find and rewrite them.
- Quote a tag containing `;` with double quotes. Rejected because CSV already
  uses double quotes at the cell level and a second layer of quoting is easy to
  get wrong by hand.
- Prefix formula-looking cells with an apostrophe. Rejected for the reason above.

## Consequences

A CSV exported from the Muniment Room now reproduces every lot field on import,
which makes CSV a usable restore path for the inventory table. Tomes stay JSON
only. A hand-written tag containing a bare `;` splits into two tags, which is
the documented behaviour.
