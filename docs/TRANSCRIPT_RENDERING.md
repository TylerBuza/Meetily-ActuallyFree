# Library and transcript rendering

## Library filtering

`frontend/src/lib/dates.ts` lazily constructs one `Intl.DateTimeFormat` for
each of eight fixed formats. No meeting, formatted string or date is retained.
`formatShortDate` and `dateSection` compare the year with the supplied local
`now` on every call. Library rows and automatic meeting titles always omit
the year. The meeting header includes it for older years. Invalid dates keep
the former `Date.toLocale*` result; `parseDate` still gives the library a
separate **Undated** section. The default locale and time zone are those of
the WebView when each formatter is created; reload after a system change.

`app/meetings/page.tsx` appends rows to each section in order and gives
`LibraryRow` stable callbacks. A filter can retain an unchanged row, including
its menu. Shift-selection reads the current filtered order. New matches still
mount; the library is not virtualized.

From `frontend/`, run `bun test tests/meeting/library-dates.test.tsx` with Bun
1.3.10. `MEETILY_MEASURE_UI=1` also prints timings. The React test renderer
alternates two matching filters over 500 synthetic dated rows. Menus and
other controls are stubbed. On Windows, the first local nine-sample median
after two warm-ups was 85.7 ms on `e103599`, 21.2 ms with formatters and
section grouping changed, and 3.2 ms with row reuse. A fresh process running
only the 500-row case counted 24,000 formatter constructions across mount and
11 updates before, three after. Timings vary with host load. Tests assert
construction and render counts, date wording and selection behavior, not
elapsed time. They do not measure browser layout, painting or desktop latency.
