# Changelog

What changed, and why it was worth changing. Newest first.

## 2026-08-08

### A folder is a question a single file cannot answer

`lib/aggregate.js` could always say what runs through a set of documents. Only
the terminal ever asked it, so the window read one file at a time and the most
useful analysis in the codebase was unreachable from the app.

There is now a **folder view**: the toolbar's second button, File > Open
Folder, or a folder dropped on the window, dragged to the icon, or named on the
command line. It leads with the two findings that are properties of the set
rather than of any file in it. **Which documents share editing-session ids**,
meaning text has travelled between them, which for a set of coursework is
closer to the real question than anything one report can show. And **which
names recur across the set**, including the ones written two ways.

Each row opens that file's own report and comes back. The summary saves as
Markdown, in the form you would attach to something.

The walk itself moved out of `bin/metapeek.js` into `lib/collect.js`, so both
surfaces refuse the same things: bundles, lock files, `node_modules`, and
anything iCloud has evicted, which is the difference between reading a folder
and quietly downloading a gigabyte of it.

**The web build reads folders too.** A browser will not walk a directory, but
`webkitdirectory` on a file input hands the page every file under one, already
walked. So the page filters a flat list where the app descends a tree, and the
rules for what counts as a document live in `lib/pick.js` where both can reach
them: the same folder read in either build comes back with the same documents
in it. Verified against the demo folder, both builds finding the same thirteen
documents, the same shared-session group and the same lock file. Two of the
app's exclusions have no meaning in a browser and are simply absent: iCloud
eviction is a filesystem state the page cannot see, and there are no
unopenable folders, because the browser opened them all before handing the
list over.

### Reading for privacy, or for how it was written

The same analysis answers two questions, and on a panel this narrow the order
of the sections is what says which one you are asking. View > Reading For now
switches between them. Nothing is hidden either way; the coursework order puts
how the document came to exist above what it gives away, and adds the editing
session count to the card. The privacy order is unchanged and is still the
default.

### Three counts that disagreed with each other

- The header said "14 findings" while counting only leaks and date conflicts.
  The signs of **how a document was made were left out of the total**, which
  understated it on exactly the files where they are the whole point. It now
  counts them, the way `bin/metapeek.js` always has.
- The card said "People: 5 named" beside a section badge reading 10. They
  counted different things: named people, against people plus email addresses
  plus organisations. The section is called **Names and addresses** now, which
  is what it holds.
- **"What does not add up"** is renamed **"Dates that contradict each other"**.
  Every entry in it is the same claim, that two recorded facts about time
  cannot both be true. The old title promised a verdict on the document and
  invited the authorship findings, which live one section up, to be read into
  it.

## 2026-08-06

### Is it redacted, or just covered?

Redacting a PDF means removing the text and then drawing over the gap. A great
many "redacted" documents are the second half without the first, and on screen
the two are identical. MetaPeek now reads the page description and reports the
text that begins inside a dark box, the redactions marked but never applied,
and — for a document that arrived as pictures of pages — that there is no text
layer, so nothing is recoverable.

Where something is covered it will **write a copy with those boxes taken off**,
so the failure can be shown to somebody rather than only described. The eye in
the toolbar, or `--uncover`. It reveals nothing a reader could not already
select; a document redacted properly is refused rather than rewritten.

Two mistakes worth recording, because the first version made both. Colour is
often set through a named space with `scn` rather than `g`, and reading only
the latter left every filled rectangle looking black. And a page is painted in
order, so text drawn *after* a box sits on top of it: that is an ordinary dark
banner with white lettering, not a leak. With both wrong, 16 of 149 ordinary
PDFs were accused. With both fixed, one is.

### Four more formats

- **iWork** (`.pages .numbers .key`). The template or import a document began
  as, every app version that has saved it since, and the identifiers that
  survive Save As. Needed a binary property-list reader.
- **SVG**. Inkscape records the absolute path of every linked or exported
  bitmap and rewrites it on every save, so a drawing carries the account name
  of the machine it was drawn on. Cleanable at both depths.
- **Email** (`.eml`). The Received chain, the sender's own IP, blind copies
  that should not be in a delivered message, private-network addresses.
- **EPUB**. Author, publisher, build tools, and the watermark a shop writes in
  to say who bought the copy.

### Reading more than one file

- **A folder** can be given instead of a file. One row per file that has
  something to report, worst first. Document bundles are one item rather than
  sixty rows of their own placeholder art, and files iCloud has evicted are
  skipped rather than silently downloaded by the gigabyte.
- **What a set says that no one file does**: every name, account, address,
  organisation and server across the whole set; names that are one person
  written two ways; documents that share editing stamps and so have content in
  common; and the Office lock files left lying in the folder, each of which is
  a file whose entire content is somebody's name.
- **Archives are opened** and the documents inside read as documents, with
  limits on depth and expansion so a hostile zip cannot run away with it.

### Cleaning has two depths

`identity` takes out who: names, addresses, the account behind the comments,
camera data. Nothing it removes changes what the document does. `history` also
takes out when and how, and pays for it: a live citation link stops resolving
and the add-in registrations go. The report says what each will leave behind,
including the one thing neither can touch, an address typed into the page.

### A command, not a dev harness

`tools/inspect.js` became `bin/metapeek.js`: exit codes, `--fail-on`, one JSON
shape for a whole run, and a read that survives an iCloud eviction. It can
stand in a pre-commit hook or a CI step and refuse a document carrying a name
into a repository about to be made public.

## 2026-08-05

- **A PDF that keeps its metadata in another object** is read properly. A
  dictionary value can be written out of line, and Quartz PDFContext writes
  every field that way, so every PDF from Preview lost its title, its producer
  and both dates, and was then reported as carrying very little.
- **The web build** went live at
  <https://coolpantsmcbadass.github.io/metapeek/>, running the same parsers
  from `lib/` on hand-written Buffer, zlib and SHA-256 shims.
- **A cleaned copy says what it will still be carrying**, because "19 things
  removed" reads as "done" and on a marked-up draft the most revealing things
  left are the ones the cleaner deliberately did not touch.
- Findings are shown worst first. Unreadable bytes are no longer reported as a
  person. An `.odt` is cleaned as thoroughly as a `.docx`, and neither is ever
  handed back with a part missing.

## 2026-08-04

- The window was redrawn as a period piece: the page draws its own frame,
  title bar and controls.
