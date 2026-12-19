# Library and transcript rendering

## Library filtering

`frontend/src/lib/dates.ts` lazily constructs at most two `Intl.DateTimeFormat`
instances for each of ten fixed formats: the system locale for English and
canonical consumers, and `zh-CN` for Chinese display. No meeting, formatted
string or date is retained in that cache.
`formatShortDate` and `dateSection` compare the year with the supplied local
`now` on every call. Library rows and automatic meeting titles always omit
the year. The meeting header includes it for older years. Invalid dates keep
the former `Date.toLocale*` result; `parseDate` still gives the library a
separate **Undated** section. The fixed formats contain no time-zone names.
They format local clock fields in UTC using the current zone's offset at
the meeting instant. This keeps separately cached days and times consistent
across zone changes and daylight saving boundaries. JavaScriptCore can
retain old local fields on a reused `Date`, so year and relative-day labels
also read a fresh copy of its timestamp. [Interface language](I18N.md) switches
immediately; changing the system's default locale still requires a reload.

`tests/lib/meeting-titles.test.ts` warms the clock in UTC before switching
to Los Angeles, Kathmandu and back. It checks automatic, group and legacy
titles, calendar boundaries, both US daylight saving transitions and invalid
dates against native locale output. In Chrome 159, switching to Pacific time
after warming the clock used to yield “Wed, Dec 31 · 2:30 AM” for
`2026-01-01T02:30:00Z`. The automatic title read back from session storage
now ends in “6:30 PM”, and `finalLiveTitle` completed it as “6:30–6:45 PM”.

`app/meetings/page.tsx` appends rows to each section in order and gives
`LibraryRow` stable callbacks. A filter can retain an unchanged row, including
its menu. The row's memo comparison includes the offset at the meeting time.
After a zone change the next library render refreshes affected rows, so a
retained result agrees with one newly mounted by clearing the filter. There
is no background zone watcher. Shift-selection reads the current filtered
order. Section keys and the date snapshot are independent of heading text, so
an open rename survives a language switch. New matches still mount; the library
is not virtualized.

From `frontend/`, run `bun test tests/meeting/library-dates.test.tsx` with Bun
1.3.10. `MEETILY_MEASURE_UI=1` also prints timings. The React test renderer
alternates two matching filters over 500 synthetic dated rows. Menus and
other controls are stubbed. On Windows, the first local nine-sample median
after two warm-ups was 85.7 ms on `e103599`, 21.2 ms with formatters and
section grouping changed, and 3.2 ms with row reuse. A fresh process running
only the 500-row case counted 24,000 formatter constructions across mount and
11 updates before, three after. Timings vary with host load. Tests assert
construction and render counts, date wording and selection behavior, not
elapsed time. The bilingual test also switches back and forth with 500 rows,
checks formatter reuse and repeats the filter in Chinese. These checks do
not measure browser layout, painting or desktop latency.

## Saved transcript pages and search targets

`hooks/usePaginatedTranscripts.ts` gives each request a snapshot of the
current meeting, rows, next SQL offset and loading flags. It claims that
snapshot synchronously. A second request from search, a scroll event or an
intersection observer cannot claim it again. Reset, refresh and route changes
supersede pending work. The underlying IPC can still finish, but only its
current owner can publish rows, errors and loading flags. A failed refresh
rejects to its caller and retains the previous metadata and transcript.

`api_get_meeting_transcripts` still receives `meetingId`, `offset` and
`limit: 100`. Native order is `audio_start_time, rowid`. The hook keeps
that order and deduplicates IDs within and across pages. The offset advances
by the number of **raw** rows received. The first page's count bounds the
walk; a smaller subsequent total shortens it. An empty or entirely repeated
page, an error or `has_more: false` also ends pagination. A new transcript or
speaker edit starts a fresh read from offset zero. These are separate SQL
reads: concurrent changes require a refresh for a consistent view.

`app/meeting-details/page-content.tsx` requests the next page as soon as the
last one completes while a linked line (`t`) or time in seconds (`ts`) is
still ahead. A time-only jump waits to highlight until starts pass the
existing half-second tolerance or the last page is loaded. Equal starts
and overlapping speech can require one more page even when the last line
already ends beyond the linked time. The audio seek and speaker callbacks are
stable across playback ticks. A far or missing target can still require reading
the whole meeting sequentially. Speaker-line review keeps its own filtered
page, and export has its own full-meeting read.

`highlightRequestKey` identifies the meeting and the `t` and `ts` parameters
independently of `highlightSegmentId`, which is only available when the
target is loaded. `TurnList` consumes the request when its scroll frame runs.
Canceling that frame leaves it pending. Replacing pages on a summary refresh
does not re-arm a completed jump. Changing or clearing the link allows a new
jump, including a return to the same target. The recorder uses the line ID
directly and clears it before a repeat jump.

`bun test tests/meeting/paginated-transcripts.test.tsx` mounts the hook and
the meeting content with synthetic IPC and a clock advancing 3 ms per page.
On `e103599`, `t350` stopped at offsets 0 and 100 (200 lines), and a
time-only link to 1,050 s highlighted `t99` and `t199`. The corrected
requests were 0, 100, 200 and 300 (400 lines), with only `t350` selected.
Other cases cover 4,250 lines, concurrent requests, navigation, refresh,
reset, repeated or missing rows and failures. This verifies request and
selection behavior, without timing a database or playing audio.

For the native integration gate, the related existing filters are
`transcript_pages_keep_insertion_order_for_missing_and_equal_times`,
`speaker_pages_filter_before_paging`,
`speaker_counts_cover_unloaded_pages_and_refresh_after_relabeling` and
`combined_speaker_edits_preserve_other_voices_and_transcript_data`.

## Virtualized turns

`components/VirtualizedTranscriptView.tsx` derives turns and the active
playback index. Its memoized `TurnList` receives that index, so clock ticks
within a turn skip the virtualizer. `recording/LiveSession.tsx` and the meeting
page keep speaker and seek callbacks stable. The React adapter owns range
updates. Its `getItemKey` callback stays stable across scrolling and points
to the new ID mapping whenever turns change. Relabeling can join adjacent
turns; measurements stay with their IDs. A search can still target a merged
member. Speaker review keeps unmerged rows, selection and individual seeks.
Effects cancel replaced search and scroll frames and ignore detached observers.

`bun test tests/meeting/virtualized-transcript.test.tsx` exercises the actual
React adapter 3.13.24 and virtual-core 3.14.0. With `MEETILY_MEASURE_UI=1`,
the fixture counts virtualizer-hook renders and key calls. It uses the React
18.3.1 test renderer, 3,000 alternating synthetic turns, a 640 px mock
viewport and 64 px rows. Counts exclude mount and scroll-idle timers. Five
fresh Windows runs with Bun 1.3.10 before and after the renderer change gave:

- 120 separate one-row scroll events: 240 → 120 list renders, 720,120 → 120
  key calls; median time for the burst 171.8 → 84.8 ms.
- 120 playback updates within a turn: 120 → 0 list renders, 360,000 → 0
  key calls; median 37.4 → 3.1 ms. The outer component still checks playback
  time; the next turn boundary renders and scrolls when follow is enabled.

Variable-height relabels and same-count replacements are separate cases.
Changed rows, measurements or widths can still require recalculation.
Host load affects elapsed time. These synthetic counts do not measure
frame rates, DOM layout, GPU work or the installed WebView.

When a speaker has a long run of fragments, `mergeTurns` collects their
text and normalizes whitespace once per merged turn. Single lines keep
their exact text. The same test file's `long speaker run` case renders
1,000 consecutive fragments plus a separate line in verbatim mode. With
`MEETILY_MEASURE_UI=1` and `-t "long speaker run"`, the first nine-sample
median after two warm-ups fell from 32.3 ms on `172696fc` to 1.2 ms.
The fixture checks the end time, minimum confidence, member IDs, first
seek target and original input. New input still rebuilds all turns.

## Live text and following the last turn

`hooks/useTranscriptStreaming.ts` compares the last turn's ID, its last
source line ID and the text. A new turn reveals five UTF-16 units immediately,
then advances by elapsed time on animation frames for up to about 800 ms.
A prefix that would split a surrogate pair includes its second unit. This
preserves code points, though a multi-code-point emoji can still appear in
stages. Replacing the array with equal values leaves the frame alone.
A fragment added to the same turn, a correction, or a speaker edit that
joins or splits existing lines shows the current text in full. A reveal
cannot mask a different string, even before its effect cleans up. Pausing,
stopping, processing, disabling streaming or requesting reduced motion ends
the reveal. The view also respects reduced motion for row entrances,
recording and listening indicators and search jumps; a static ring marks a
search hit.

`hooks/useAutoScroll.ts` receives the viewport, inner content and a live
enable flag from `TurnList`. A passive scroll listener remembers whether the
reader is within 100 px of the bottom. A `ResizeObserver` on both elements
keeps that position through merged text growth, wrapping and delayed row
measurements, including the space for recording controls. Scrolling away
takes effect immediately; returning near the bottom resumes following. A
second measurement can precede the previous scroll event. Only a matching
pending bottom offset is ignored. No delayed scroll timer survives a pause,
Stop or navigation.

The hook returns a ref so the recorder's virtualizer can leave the bottom
position to the observer. While reading earlier text, it compensates for
resized rows entirely above the viewport. Growth inside a partially visible
turn keeps the reading position. Native scroll anchoring is disabled on the
recorder viewport to avoid a second adjustment when the footer disappears.
The first nine live rows use the same spacing as the virtual list and are
measured in normal flow. At ten turns their cached heights keep the browser
from clamping the reader to a much shorter estimated list. Saved transcripts
keep their existing spacing, search, review and playback controls.

Run `bun test tests/hooks/transcript-streaming.test.tsx` separately from
`bun test tests/meeting/virtualized-transcript.test.tsx`. With synthetic
data the previous renderer kept showing “Hello” after the next fragment
arrived; it now shows “Hello from the same speaker”. The fixtures control
animation frames, motion preference, scroll events and resize notifications.
They cover canceled work, Unicode boundaries, a 240 px increase within one
turn, late scroll events and the transition to virtualization.

### Browser checks

A temporary offline fixture bundled the production `LiveSession`, library
and meeting page with Bun 1.3.10, React 18.3.1, TanStack, Framer Motion, the
app's Tailwind CSS and local Inter font. It used synthetic IPC, navigation,
recording state and audio time. Headless Chrome 159 on Windows ran the
actual observers, layout, animations and wheel, mouse and keyboard events
at 1320 × 840 CSS pixels. Row positions are relative to the scroll viewport.
This does not exercise the installed WebView, native recording or audio.

For a paused search hit on line 250, scroll up to 640 px and invoke the
summary's `onMeetingUpdated`. Hold the last page of the 0, 100, 200 offset
sequence, then release it. The previous jump replayed at 15,712 px in the
fixed-height fixture and 19,762 px in Chrome. Both line and time-only links
now stay at 640 px through that refresh, with no extra scroll calls or seeks.
Clearing the query and revisiting the hit scrolls and seeks again.

With a delayed fourth page, the link to line 351 highlighted its merged
turn 350 once, 12 px from center, and sought to 1,053 s. Mounted rows were
96–232.5 px tall. Rapid route switches ignored late responses. Speaker review
kept separate seek times for the three merged members, and Escape restored
the original position and keyboard focus. Playback followed the next page
and turning follow off left the viewport in place.

At 500 px transcript width, the tenth turn previously changed `scrollTop`
from 439 to 109 px. After measuring short rows, it stayed at 411 px and the
same line moved 0.7 px due to height rounding. Reading inside a tall merged
Chinese turn previously moved 386 px on append; it now stays at 4,829 px.
With 250 initial lines, 30 offscreen updates held the same visible line
and offset. Returning to the bottom and merging during six width changes
(470–990 px) left zero bottom gap at each settled width. The 39-character
Chinese label and 297-character body wrapped without horizontal overflow.
