"""
CSV formula-injection protection for exported text, reversible on import.

A spreadsheet runs a cell as a formula when its text starts with = + - @
(also after leading spaces in some programs), or starts with a tab or
carriage return. Exported client-supplied text (device_id, trip_id, log_id)
is therefore written with a leading apostrophe when it would trigger that,
which spreadsheets display as plain text. Stored values are never changed:
this is applied only while serialising CSV.

Reversibility
-------------
needs_escape() also matches text that already starts with apostrophes
before a trigger ("'=x"), so an original value can never be confused with
an escaped one: escape adds exactly one apostrophe, unescape removes exactly
one, and only when the rest is itself something escape would have protected.
So unescape_cell(escape_cell(v)) == v for every string, and a value that was
not escaped is left alone by unescape_cell.

Numbers (int/float) and None are returned unchanged, so negative
coordinates or accuracies are written as numbers.
"""

import re

_TRIGGER = re.compile(r"^'*(?:[\t\r]|\s*[=+\-@])")


def needs_escape(value) -> bool:
    return isinstance(value, str) and bool(_TRIGGER.match(value))


def escape_cell(value):
    return "'" + value if needs_escape(value) else value


def unescape_cell(value):
    if isinstance(value, str) and value.startswith("'") and needs_escape(value[1:]):
        return value[1:]
    return value
