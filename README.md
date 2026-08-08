# MetaPeek

Drop a document in, see everything it quietly remembers: who touched it, how
long they worked on it, and what it gives away about them.

A desktop app for macOS and a web page that does the same job. Everything
happens locally, there is no network code in either build, and your original
file is never modified.

## Using it in a browser

**<https://coolpantsmcbadass.github.io/metapeek/>** — nothing to install, and
it works on any operating system.

The page reads your file in the tab. It is served with a Content-Security-Policy
that has `connect-src 'none'` and every other source set to `'self'`, so the
browser will not let it reach another host by any route it offers: load the
page, turn the network off, and it still works. That is a stronger promise than
the desktop app can make, and it is the reason the web build exists.

There is no exception to that, deliberately. A GoatCounter visit pixel used to
sit in `img-src`, which made the paragraph above true of connections but not of
requests, and meant one host could tell the page had been opened. It was worth
less than the asterisk it cost, and it is gone: no counter, no cookie, no
third-party request of any kind.

It opens light whatever your system is set to, matching the app's own default,
with a button at the right of the toolbar to switch. The choice is remembered.
`web/theme.js` is loaded from `<head>` rather than with the other scripts so
that a stored preference is applied before the first paint; the page's CSP
rules out doing that inline.

The same parsers run in both builds. `lib/` is written for Node and the browser
gets it through hand-written `Buffer`, `zlib` and SHA-256 shims, so there is one
copy of the parsing code rather than two that drift. `tools/selftest-web.js`
holds the two side by side and checks that every field of every report comes out
the same; it is run against several hundred real documents.

## Running the desktop app

```
npm install
npm start
```

Or open a file straight away:

```
npm start -- ~/Desktop/report.docx
npm start -- fileA.docx fileB.docx     # compares the two
npm start -- ~/Desktop/submissions     # reads the whole folder
```

## Reading a folder

The second toolbar button, File > Open Folder, or a folder dropped on the
window. Everything under it that MetaPeek can read is parsed, and the panel
leads with the two things that are properties of the set rather than of any
file in it: which documents share editing-session ids, meaning text has
travelled between them, and which names recur across the files. Each row opens
that document's own report and comes back. The summary saves as Markdown.

The same analysis the command line prints under **What a set of files says**,
below. **The web build does this too**, through a directory input rather than
a filesystem walk; `lib/pick.js` holds the rules for what counts as a document
so the two builds agree on what is in a folder.

## Reading for privacy, or for how it was written

View > Reading For. The analysis is identical either way and nothing is
hidden by either; only the order changes, because on a panel this narrow the
order is what says which finding matters.

**Privacy**, the default, leads with who and what the file gives away.
**How It Was Written** leads with how the document came to exist: the signs of
outside authorship, the editing sessions and the clock, then the dates. It is
the order you want when the question is whether somebody wrote the thing they
handed in.

## Building an app

```
npm run dist         # dist/MetaPeek-0.1.0-arm64.dmg and the Intel one beside it
npm run pack         # just the .app, no disk image, for a quick check
npm run install-app  # put the build in /Applications
```

`install-app` picks the build matching this Mac's architecture, replaces
whatever is installed, and registers it. It also takes the copy in `dist/`
back out of the Launch Services database, because otherwise MetaPeek appears
twice in every "Open With" menu.

The build is unsigned, because signing needs a paid Apple developer account.
macOS quarantines anything unsigned that arrives from elsewhere, so a copy
handed to someone else opens with "MetaPeek is damaged and can't be opened",
which is Gatekeeper being misleading rather than a real problem. The fix, once,
after dragging it to Applications:

```
xattr -dr com.apple.quarantine /Applications/MetaPeek.app
```

The app registers as a **viewer** for the formats it reads, so it appears under
"Open With" for a document without ever becoming the default for one.

## What it reads

| Family | Formats | Notable things it finds |
| --- | --- | --- |
| Office Open XML | `.docx .docm .xlsx .xlsm .pptx .pptm` and templates | Editing time, save count, **editing-session IDs** (RSIDs, which also link documents that have swapped content), tracked changes with author names, comment authors and their sign-in addresses, hidden text, hidden sheets, speaker notes, linked network paths, custom and SharePoint properties, macros, EXIF in embedded photos |
| OpenDocument | `.odt .ods .odp .odg` | Editing duration, save cycles, both author names, tracked changes, user-defined fields |
| Legacy Office | `.doc .xls .ppt .msg` | Summary property sets, total editing time, **the last places the file was saved** including usernames and network shares |
| PDF | `.pdf` | Document info, XMP including Adobe's own edit history, appended revisions (earlier versions still inside), annotation authors, JavaScript, embedded files |
| RTF | `.rtf` | The `\info` group: author, operator, edit minutes, generator |
| Images | `.jpg .png .tiff .heic .webp` | GPS coordinates, camera and lens model, **serial numbers**, capture dates, editing software |
| iWork | `.pages .numbers .key` | The template or import it began as, **every app version that has saved it**, and the identifiers that survive Save As |
| SVG | `.svg` | Editor and version, author, and the **absolute paths** Inkscape records for linked and exported bitmaps |
| Email | `.eml` | The Received chain and the addresses in it, the sender's own IP, blind copies, mail program |
| EPUB | `.epub` | Author, publisher, build tools, and **watermarks identifying the buyer** |

Anything else falls back to file system details plus a scan for readable
paths and addresses.

### Files stored in iCloud

Under iCloud Drive's "Optimize Mac Storage", files you have not opened recently
are evicted: the name stays on disk, the contents live only in iCloud. Reading
one triggers a download, and a stalled download surfaces as
`ETIMEDOUT: connection timed out, read` — which is why it tends to happen on
older files.

MetaPeek handles this rather than failing. It detects an evicted file before
reading (real size, zero blocks on disk), asks the file provider to fetch it,
waits for the contents to land, and retries the read up to three times, showing
progress while it waits. Errors that a retry cannot fix, such as a missing file
or a permissions problem, fail immediately instead of stalling. If the download
genuinely times out, the message names iCloud as the cause and says what to do
about it instead of printing the errno.

## What it works out

**Everyone who has touched it.** One list of every name the file carries, with
what each person did and where that came from: the author and last-saver fields,
tracked-change and comment authors, sign-in addresses, usernames recovered from
stored file paths, and the organisation on the file. Office defaults like
"Windows User" are marked as defaults rather than presented as people.

**The work behind it.** Editing time, the share of the text that appeared in a
single editing session, and how much of the finished text the recorded time can
actually account for. At a generous composing pace of 25 words a minute, a document
with 3,000 words and 2 minutes on the clock reports that about 2% of it could
have been typed there; the rest arrived by paste, template or dictation. Where
tracked changes exist, words added and removed are counted per person from the
text itself rather than estimated.

The size of Word's RSID table is **not** reported as a figure. Word mints an ID
per editing session and never clears the table, and IDs travel with pasted
content, so the count is inflated by sessions that happened in other documents
entirely — on real files it runs two to four times the number attached to
surviving text. What is reported instead is where the text sits across those
IDs, which is the measurement that means something. See "How it was made"
below. The raw counts stay in the field list as the evidence behind it, and
editing time is divided by the save count rather than by any of them.

**Its life so far.** Every timestamp on one strip, from the document's own
properties, the zip wrapper, tracked changes, XMP history and the file system,
each labelled with where it came from.

**What it gives away.** Findings ranked by how much they identify you, each
with a plain-English explanation and what to do about it.

**What does not add up.** Contradictions between the file's own records:
modified before created, dates in the future, a Word file Word never saved,
2,000 words with two minutes on the clock, internal and external dates that
disagree.

## Cleaning a file

For zip-based Office and OpenDocument files, and for JPEG and PNG, MetaPeek
writes a cleaned **copy** next to the original. It refuses to rewrite PDFs and
legacy Office files rather than risk corrupting them, and tells you what to do
instead.

The test for a cleaned copy is that MetaPeek's own report on it comes back
empty, so everything the report can read is something the scrub has to remove:

- author, last-saved-by, company, manager, title, subject, keywords, comments
- the created, modified and last-printed dates
- editing time, revision count and template path
- **the editing-session IDs**, which otherwise still record how many sittings
  the text was built up over
- custom and SharePoint properties, and the account addresses stored behind
  comments in `word/people.xml`
- every name in tracked changes and comments, renamed to "Author"
- **Office add-in parts**, along with the relationships and content-type
  entries that point at them
- **citation-manager field codes**, whose payload carries the account and
  library IDs of whoever inserted the reference. The field is emptied rather
  than deleted, so the page still reads identically; only the live link back
  to Zotero or Mendeley is broken
- the stored list of headings, sheet names and slide titles, which survives
  deleting the content it describes
- EXIF and location data in embedded photos, and the timestamps on every part
  inside the package

The cleaned copy also gets Word's own "remove personal information on save"
switch turned on. That is true of it, and it stops the file from incriminating
itself: an empty session table with a zeroed clock is otherwise one of the
signs of a document Word never wrote.

Comments themselves are left in place. They are content rather than metadata,
and the report says plainly that they are still there.

## How it was made

The report leads with what the file says about its own making, when it says
anything at all. The measurement behind most of it is where the text sits.

Word tags every run of text with the ID of the editing session that produced
it. Text typed over days spreads thinly across many tags. Text pasted,
imported or generated arrives under one. MetaPeek measures that spread rather
than counting the tags, because the count is inflated by IDs that travel with
pasted content and says almost nothing on its own.

One tag is not enough on its own: somebody who opens Word, writes for two
hours and saves once leaves one tag too. The editing clock separates the two.
If the recorded time can account for the words, one session means one sitting
and nothing is reported.

Measured against real documents, the two populations separate cleanly: files
written by hand keep their largest block under about three quarters of the
text, while pasted and generated ones sit at 90% and above. Nothing is said
about the middle, because nothing certain can be.

The other signs:

- a document library named in the properties (python-docx, Aspose, Pandoc,
  docx4j, a PDF generator, a headless browser)
- an Office add-in that was open on the document, identified by its store ID.
  Grammarly is the one currently named; anything else is reported honestly as
  an add-in with its ID. Citation managers are read from their field codes
- the creation stamp `2013-12-23T23:15:00Z`, which is the date baked into the
  blank template python-docx ships with
- Word's own word and character counters left at zero while the body holds text
- no revision-save IDs at all in a file that says Word wrote it
- an editing clock reading zero, unless the text's spread across sessions
  shows real editing anyway
- an editing clock longer than the gap between the creation and modification
  dates, which is impossible unless a date was changed
- a file created before the version of Word that claims to have written it
  was released

None of these prove anything on its own, and the wording in the app says so.
A report produced by a system legitimately has a library's name on it; a
document assembled from a template legitimately inherits its dates. What the
section reports is what the file's own bookkeeping supports.

## On the command line

The same engine, without Electron:

```
node bin/metapeek.js file.pdf              # the report, in the terminal
node bin/metapeek.js ~/Documents/drafts    # a folder, as a table, worst first
node bin/metapeek.js *.docx --json         # one JSON array for the whole run
node bin/metapeek.js draft.docx --fail-on high --quiet
```

Give it a folder and it walks the tree and prints one row per file that has
something to report, worst first, with the finding that stands out. Files with
nothing are counted rather than listed, because a folder of eighty photographs
has seventy-six that are fine and listing them buries the four that are not.
`--json` still carries every file. `--full` prints whole reports instead of the
table, and `--all` opens files whose extension is not a format MetaPeek reads.

The walk skips what is not a document: hidden files, `node_modules` and
friends, and **document bundles**. That last one matters on a Mac, where
Keynote, Pages and Numbers can each save as a folder the Finder draws as a
single icon; walking into one turns a presentation into sixty rows of its own
placeholder art.

Files that iCloud has evicted are counted and skipped rather than fetched.
Reading one file somebody asked for by name is worth waiting for a download;
doing it to a tree is not. Pointing this at a Desktop found 315 evicted files,
which turned a scan into most of a gigabyte of downloads nobody asked for.
`--download` reads them anyway.

### What a set of files says

After the table comes what no single report can tell you: every name, account,
address, organisation, server and piece of software across the whole set, with
counts. Two findings only exist here.

**The same person, written more than one way.** One file saying "William
Parker" is a name. Nineteen files saying "Joseph Parker" and six saying
"William Parker" is the fact that those are one person, which matters to
anybody publishing under one of the two and not the other. Names that reduce
to the same letters are reported as certain; a shared surname is offered as a
question, because two people called Parker are common.

**Documents with content in common.** Word stamps each editing session with a
random id and leaves the table in the file, and the stamps travel with text
that is copied between documents. Files holding several of the same ones are
grouped. This finds shared ancestry that a matching `rsidRoot` misses, because
`rsidRoot` only says which document a file was started from.

**Office lock files** are reported too. A `~$` file is not a document: it is a
file whose entire content is the name of whoever had the document open, left
behind by a crash or a force quit, and it gets sent on with a folder without
anyone noticing. It can name somebody other than the sender.

### Cleaning

```
node bin/metapeek.js ~/Documents/drafts --clean identity
node bin/metapeek.js report.docx --clean history
```

Two depths, and the line between them is what removal **costs**, not how much
of it there is.

**identity** takes out who: the names, the addresses, the account behind the
comments, the company, the camera data in the photos. Nothing it removes
changes what the document says, how it behaves, or what it can still do. A
citation stays live, an add-in stays registered, the editing history stays.

**history** takes out who, when and how, and some of that has a price. The
citation field codes are emptied, so a live Zotero or Mendeley link stops
resolving and only the cached text remains. The add-in registrations go. The
dates and the editing-session ids go, which is the point.

`history` is the default when no depth is named, because that is what cleaning
did before there was a choice.

The cleaned copy is written beside the original with `(scrubbed)` in the name,
never over it, and never over anything else: an existing file of that name
stops the write rather than replacing it, and a file that is already a cleaned
copy is skipped, so running over the same folder twice does not produce
`… (scrubbed) (scrubbed).docx`.

Whichever depth is used, the copy must not incriminate itself. Stripping the
session ids once made every run fall back to a single id, so the cleaned file
reported "one sitting, 100% of the text" and got flagged as a paste. Both
depths are tested for raising nothing about how the file was made.

## Is it redacted, or just covered?

Redacting a PDF means removing the text and then drawing over the gap. A great
many "redacted" documents are the second half without the first: a filled
rectangle painted over text that is still in the file, still selectable, still
copied out by any reader. On screen the two are identical.

MetaPeek reads the page description and puts the filled rectangles and the
points where text starts into the same coordinate space, then reports the text
that begins inside a dark box. It also reports redactions that were **marked
but never applied**, which is Acrobat's own two-step process left half done.

For a document that arrived as pictures of pages it says the other useful
thing: there is no text layer, so there is nothing to select or recover, and
anything blacked out before it was flattened is genuinely gone.

It is deliberately conservative, because both mistakes are expensive. Only dark
fills count, since shading behind a table cell is a rectangle with text on it
too. Only the start of a run is tested, since glyph widths need the font. And
**paint order decides what covers what**: text drawn after a box sits on top of
it, which is an ordinary dark banner with white lettering, and only text drawn
before a box is underneath it. Ignoring that, and treating a colour set through
a named space as the black a page starts at, flagged 16 of 149 ordinary PDFs on
one Desktop. Both are fixed and tested; the same corpus now flags one.

### Saving a copy with the boxes taken off

Where a box is covering text that is still in the file, MetaPeek will write a
copy with that box removed, so what it was hiding can be seen and shown to
somebody. In the app it is the eye in the toolbar, which appears only on a file
where something is actually covered; on the command line it is `--uncover`.

This reveals nothing that was not already there. The words are in the file: any
reader will select and copy them, and `pdftotext` prints them without being
asked. What the copy does is make that visible on the page, which is what it
takes to show an agency that their redaction failed, or to check your own
before it goes out.

Only rectangles that are sitting on top of text are removed, so a document that
was redacted properly is refused rather than quietly rewritten. The original is
never edited: PDF's own incremental update appends the corrected pages and
chains back to the old cross-reference, in whichever form the file already uses,
a table or a compressed stream. The earlier version stays inside the copy, which
is right, because the point here is to reveal rather than to launder.

## Archives

Drop a zip in and the documents inside it are read as documents, each with its
own report, and what they give away is reported as what the archive gives away.

The archive is the unit that actually gets sent. Listing the names inside and
stopping there put the one moment nobody checks out of reach: the documents
were dealt with before they went in, so the zip feels dealt with too. An
archive has no author of its own, so it does not claim one; its summary speaks
for what it holds.

A zip inside a zip is followed, because that is a real way to send things and
also the shape a hostile file takes. Three levels deep, two hundred documents,
and 256 MB of expansion, shared across the whole nest so a zip of zips cannot
spend the budget once per level. A 598 KB archive declaring 600 MB inside stops
after five and says it stopped. `__MACOSX` entries and dotfiles are skipped,
since nobody meant to send those either.

Office and OpenDocument files are zips too, and are not treated this way: a
`.docx` is a document, not an archive of its own XML.

`--fail-on high|medium|low|any` exits 1 when a file carries a finding that
severe or worse, which makes it usable as a pre-commit hook or a CI step:
something that refuses to let a document carrying a name, an address or an
editing history into a repository that is about to be public. `--quiet` prints
one line per file that has findings and nothing for the files that do not.

Exit codes are 0 for nothing to report, 1 for findings at or above `--fail-on`,
and 2 if a file could not be read. A file that cannot be read is reported and
the rest of the run continues, so one bad path does not decide the outcome.

## What changed when

[CHANGELOG.md](CHANGELOG.md).

## Development

```
npm test                        # every check below, and the web build's freshness
node tools/selftest.js          # checks against synthetic fixtures
```

`tools/selftest.js` builds files that contain exactly the things MetaPeek claims
to find — GPS in a photo, tracked changes, hidden text, network paths — and
asserts it finds them. It also checks that random bytes produce no findings at
all, which is the failure mode that matters most: a tool like this is only
useful if you can trust it when it says nothing is there.

### The web build

```
npm run bundle                  # rebuild docs/ from lib/, renderer/ and web/
npm run serve                   # rebuild, then serve docs/ on :8123
node tools/selftest-web.js      # shims against Node's own Buffer, zlib, crypto
node tools/selftest-web.js --list files.txt   # and whole reports, over real files
```

`docs/` is generated and committed, because that is what GitHub Pages serves.
Do not edit `docs/app.js`, `docs/app.css`, `docs/bridge.js`, `docs/theme.js` or
the bundle by hand; `tools/bundle.js` overwrites all five. Only
`docs/index.html`, `docs/web.css` and `docs/favicon.svg` are written for the
web, because they are the only things that genuinely differ. `npm test` fails
if the committed build is stale.

`docs/app.css` also picks up a generated block at the end. The app decides its
theme in `main.js` and lets Chromium answer `prefers-color-scheme` from it, so
`app.css` keeps its dark palette in a media query. The web page has a button
instead, which has to force dark on a machine set to light, and a media query
cannot be switched on from script. `tools/bundle.js` rewrites the media
query's contents under `:root[data-theme="dark"]` rather than have a second
palette sitting beside the first going stale.

Given files, `selftest-web.js` runs both builds over each one and compares the
reports field by field. Passing it a folder of real documents is the test worth
running before shipping a change to a parser; the shims were written against
577 of them.

## Layout

```
main.js          Electron main process; all file reading and parsing
preload.js       the only bridge to the window
lib/zip.js       ZIP reader and writer (no dependencies)
lib/xml.js       small XML scanner for Office metadata parts
lib/ooxml.js     Word, Excel, PowerPoint
lib/odf.js       OpenDocument
lib/ole.js       Compound File Binary Format, legacy Office
lib/pdf.js       PDF info dictionary, XMP, structure
lib/rtf.js       RTF \info group
lib/image.js     EXIF, XMP and PNG chunks
lib/analyze.js   picks a parser, derives effort, anomalies, de-duplicates
lib/collect.js   walks a path; the app and the CLI
lib/pick.js      what counts as a document, shared with the web build too
lib/aggregate.js what a set of documents says that no one of them does
lib/scrub.js     writes cleaned copies
lib/readfile.js  reading that survives iCloud eviction and slow fetches
renderer/        the interface, shared by both builds
web/shims/       Buffer, zlib and SHA-256, so lib/ runs in a browser
web/bridge.js    the web build's stand-in for preload.js
tools/bundle.js  packs lib/ + shims + renderer/ into docs/
docs/            the generated web build, served by GitHub Pages
build/           the icon, and the script that draws it
```

The app has no runtime dependencies beyond Electron itself, and the web build
has none at all. Every format is parsed from the bytes up, and so is everything
the browser is missing: the DEFLATE decompressor, the compressor that writes
cleaned copies, and SHA-256. The packager is a dev dependency and nothing in
`lib/`, `renderer/` or `web/` knows it exists.

The browser does ship all three of those natively, in `DecompressionStream` and
`crypto.subtle`, and neither can be used here: both are asynchronous, and every
parser in `lib/` reads compressed parts inline. Making them async would make
`analyze()` async and every function above it with it, in both builds. Writing
the synchronous versions was the smaller change.

## The icon

`build/make-icon.js` draws it and bakes the `.icns`, so the icon is source
rather than a binary someone has to keep in sync:

```
npm run icon                        # redraw build/icon.svg, .icns and .png
node build/make-icon.js --preview   # write both colour variants to look at
```

It is the report in one picture: a page, and under the writing the band of
ticks the report opens with — the part of the document the document does not
show you. It uses the interface's own tokens, so the icon and the window are
demonstrably the same object.

Running from source there is no bundle to take a Dock icon from, so the app
sets one itself; a packaged build gets it from the bundle instead.

## The window

MetaPeek opens as a 420-point inspector palette rather than a document window,
so it can sit beside the file it is describing.

A report opens as the file name, the whole life of the document drawn as one
strip of ticks, and a block of plain answers: time spent editing, words, the
largest single sitting, how much of it was written elsewhere, first to last
edit, who is named, which add-ins were used. No explanations, no clicking.

"Largest single sitting" is the share of the text carrying one editing-session
stamp. It leads because it is the finding; the count of sessions is not, and it
sits below in the section where there is room to say what it counts and what it
leaves out. An earlier version led with that count and read as "how many times
I sat down to work", which is not what Word records.

When a file carries a strong or moderate sign of how it was made, that sign
appears in the summary too, named for what it shows — "Text arrived in one
block", "Built by a program" — rather than as a severity word. A grade with no
subject is not information.

Every section below that starts shut. Each one shows a tally, so a file with
something to say says so without being opened. Opening a section is how you
ask for the reasoning: a stat explains itself when you click it, and a finding
opens past its first two lines.

Appearance is under View > Appearance: Light, Dark, or Match System. The
choice is saved in `settings.json` in the app's user-data folder and applied
through `nativeTheme`, so the stylesheet's `prefers-color-scheme` rules do the
work and know nothing about the setting.

Two rules the interface has to keep. Nothing may depend on an animation
actually running — a window that is behind another one has its animations
throttled, so an entrance with a delay would leave real content invisible.
And scroll anchoring is off on the scrolling pane, because reports are built
by appending and Chromium reads that as the page growing under the reader.
