# Discovarr

A media request and discovery manager for a self-hosted library, packaged as a
Docker image. Users browse a catalog, request movies, series, books or
audiobooks, and requests flow to Radarr, Sonarr, Readarr or Shelfarr for
download. Statuses reconcile back from those services on a schedule. Books can
also run on the Google Books and Apple Books catalogues with no second app,
and an available ebook can be sent to a Kindle email address from its page.

It is a self-contained implementation inspired by the domain model of
[Seerr](https://github.com/seerr-team/seerr): the same `media` / `request` /
`season` entities, the same numeric lifecycle statuses, and a similar
`/api/v1/...` API surface. No Seerr code is vendored.

## New in version 2.6

- **Typo-tolerant search** — Discover and Books search now find a title or an
  author when a word is misspelled, such as `lemon snacket` for Lemony Snicket.
  The `/api/v1/search` answer also carries matching authors and actors with
  their follow state, and author and actor cards in Discover have a **Follow**
  button.
- **Account Following list** — Account has a **Following** panel for every
  followed author and actor. Each row has an **Upcoming and new only** or
  **All new finds** choice, an **Auto-request new titles** switch and an
  **Unfollow** button.
- **Quieter follow alerts** — The default **Upcoming and new only** mode alerts
  for a release date in the future or within the last 30 days and records older
  finds silently. Book editions with the same title fold into one alert, and
  switching to **All new finds** does not replay old finds.
- **Automatic requests per follow** — Turn on **Request new titles
  automatically** for a follow. A new book, film or series is filed through the
  follower's own account and permissions; the notification says when the
  request was filed or why it could not be.
- **Follow email alerts and a daily summary** — Follow notifications can send
  an email when the follow event is ticked, SMTP is configured and the account
  has email on. Choose **Instant** or **Daily summary** in Account →
  Notifications; the new **Followed Daily Digest** job sends one summary for all
  held items.
- **More from people you follow** — Discover and Books show a **More from
  people you follow** shelf for the authors and actors this account follows.
- **Request from follow notifications** — A follow notification for a title
  that is not yet in hand has a **Request** button, or an **Available** or
  **Requested** badge when that applies.
- **Follow API and Android TV** — `/api/v1/follows` lists, creates, edits and
  deletes follows. The Android TV app shows matching authors and actors in
  search with **Follow** and **Following** buttons, and lists followed people
  with an **Unfollow** button.

## New in version 2.5

- **Authors and actors in Discover search** — a search now lists matching
  authors and actors above the title grid, and both appear in the suggestions
  dropdown. An author result opens the author page with every book by that
  author. Author names on book cards link to the author page too.
- **Author page fix** — an author page opens even when the catalogue does not
  answer the `inauthor` query; it falls back to a plain name search before it
  shows an empty shelf.
- **Follow authors and actors** — the author page and every actor page have a
  **Follow** button. Turn it on to get a notification when a new book appears
  for that author or a new film or series appears for that actor. The new
  **Followed Authors & Actors** job checks them every six hours and can be run
  from Settings → Tasks. Turn the follow notification on under Account →
  Notifications to send it to your push devices.
- **Three-second autosearch** — the search starts three seconds after you stop
  typing, even after one letter. It still works with Enter or the Search button,
  and the `Cancel` button stops a pending search.

## New in version 2.4

- **One Kindle email per account** — the Account page has a **Kindle email**
  panel. Each account saves one address, replaces it by saving again, and can
  remove it. Ordinary accounts send only to their own address, and automatic
  sends go to the requester's own address.
- **The admin sees and switches between all Kindle emails** — Settings → Books
  lists every account's Kindle email under **Account emails**. The admin can
  pick any account email or shared address beside **Send to Kindle** on every
  book card and page. Shared addresses keep their settings controls.

## New in version 2.3

- **Book covers from Readarr and Shelfarr** — books synced from either library
  now keep their cover. Shelfarr covers are saved on the shelf, and a cover on
  an HTTP Readarr or Shelfarr address loads through Discovarr's local cover
  proxy, so it shows on an HTTPS page too. Run a sync to fill covers on books
  already on the shelf.
- **Pick the Kindle address and see the result** — when Settings → Books has
  more than one email address, a picker sits beside **Send to Kindle** on every
  book card and page. The button shows **Sending…**, then **Sent** or **Failed**
  without a reload, and the failure reason is in its tooltip.
- **Send to Kindle from Readarr or a local book folder** — Readarr users now
  get the button too. Discovarr reads the file Readarr reports, directly or
  through a **Book folder** that maps the path into the container. When Shelfarr
  and Readarr are both connected, Readarr is the fallback if Shelfarr has no
  file. Audiobooks stay on the shelf.
- **Send history and Retry** — Settings → Books lists the last 50 sends with
  book, address, file, size, status and time. A failed send has a **Retry**
  button that sends it again to the same address.
- **Auto-send when a requested book arrives** — a switch in Settings → Books
  sends a book this user requested to the default Kindle address as soon as the
  library sync finds the ebook file. Each send logs and notifies the user.
- **One search for films, series and books** — the top bar has one search box
  on desktop, with suggestions that put book matches beside film and series
  matches. Discover search results now include books, and an ISBN or ASIN finds
  the named book. The mobile Discover search uses the same results. The top bar
  box stays out of the way below 1120px, where the page search is already there.
- **Scan an ISBN barcode** — the Books search has a **Scan barcode** button on
  browsers with `BarcodeDetector` and a camera (Chrome on Android, for example).
  It opens the rear camera, reads an EAN-13 ISBN barcode and starts the search.
  Browsers without a barcode reader, including iOS Safari, hide the button and
  keep manual entry.
- **iPhone fix from WebKit** — the Users settings cards no longer scroll
  sideways on an iPhone in the WebKit check.
- **Unraid template refresh** — the Community Apps template lists the new
  features and search terms for 2.3.

## New in version 2.2

- **Send to Kindle** — an available ebook shows a **Send to Kindle** button on
  its card and its page, beside the Available badge. It emails the ebook file
  from Shelfarr as an attachment to the default Kindle address. Set it up in
  the new **Settings → Books** tab: turn on book emails, save the SMTP mail
  server, add one or more email addresses, choose the default, and press **Send
  a test message**. Each send logs and notifies the pending, sent or failed
  result.
- **ISBN and ASIN search** — the Books search box accepts an ISBN-10, ISBN-13
  or Kindle ASIN, bare or labelled. Google Books and Apple Books are asked
  first. Open Library, which needs no key, answers a lookup neither knows,
  including ASINs, and only the matched book is shown. A number with a broken
  checksum is searched as plain text.
- **Book editions** — editions and duplicate listings of one work fold into
  one card with the main edition on top. A book page lists every edition in
  **Editions of this book**, with its year, pages and status. Opening another
  edition shows its own cover, description and what differs from the main
  edition.
- **Available only** — a switch on the Books and browse filter rails keeps the
  titles already downloaded in your library.
- **One wording set** — every film, series and book page uses **Request**,
  **Requested** and **Available** in the same button shape and icon size. The
  old "In library" and "Already requested" labels are gone.
- **iPhone fixes** — form fields no longer zoom when tapped, and they open the
  right keyboard. Home-screen icons follow the account's theme, launch images
  match current iPhone sizes, and a note shows how to add the app to the home
  screen. Back closes an open sheet or dialog before it leaves the page. Tap
  targets are thumb-sized, hover styles do not stick after a tap, and the page
  does not bounce behind a sheet. `docs/ios.md` holds the on-device checklist.

## New in version 2.1

- **Cinematic redesign** — a glass top bar and phone tab bar, a gradient
  backdrop, pill tabs and buttons, rounded glass panels, and refreshed tables,
  dialogs and forms across every page, including Settings and sign-in.
- **One card system** — film, series and book cards share the same full-bleed
  poster, glass body, hover lift and aligned action row. The Books page uses the
  same grid, with a glass header above it.
- **Discover hero carousel** — the first page of Discover leads with up to five
  trending films and series, their artwork and overview, and a muted looping
  trailer with a sound toggle. It pauses on hover, focus or a hidden tab and
  stops moving under reduced motion. Search, filters and later pages keep the
  plain grid.
- **Inline trailers on title pages** — film, series and library media pages play
  the TMDB trailer in the page with a sound toggle and captions off, and keep
  the YouTube link. Trailer lookups are cached.

## New in version 2.0

- **Books and audiobooks** — a **Books** tab built like Discover: a **Browse**
  column with Discover, Ebooks, Audiobooks and Recommendations, a **Filters**
  column for format, genre, release years and sort order, and cards with cover,
  author, year and a Request button. A book page mirrors a film page, with the
  series or the author's other books beside it and a picker to request several
  volumes. Books also work on the watchlist and the calendar, including the
  `.ics` feed and the Android TV app.
- **Google Books and Apple Books** — a Google Books API key in **Settings →
  General → API keys** fills the shelf with books and searches by title or
  author. Apple's public audiobook catalogue adds audiobooks beside them, with
  no key of its own. The key can also come from `GOOGLE_BOOKS_API_KEY`.
- **Readarr and Shelfarr** — **Settings → Integrations** now has one **Books**
  panel. Choose Readarr or Shelfarr, enter its URL and key, and approved book and
  audiobook requests go there. Shelfarr uses its native `/api` endpoints with a
  token that has `search:read,requests:write` and starts the search at once; the
  library sync reads Shelfarr's available books, marks them **Available** and
  closes their requests. Readarr stays as the fallback and also syncs its book
  shelf, covers and file status.
- **Tidier Settings** — API tokens moved to **Settings → General → Your API
  tokens** and the separate API tokens tab is gone. Streaming services have
  their own section in General, and Integrations keeps only the service
  connections.
- **Settings refresh** — one **Save** button at the top of the General,
  Integrations, Notifications and Tasks tabs, Discovery and blocklist controls
  in General, on/off switches for every integration, profile and library, Jobs
  and Cache tables in Tasks, and an About tab. Plex libraries and Readarr
  folders can be picked after their connection is saved.
- **Books in the Android TV app** — the TV app reads the same book shelf,
  search, calendar, watchlist and requests, and the health endpoint reports
  whether books are switched on.
- **Upgrade from 1.2.x** — the database moves to schema 9 on first start in one
  transaction. Films, series, requests and settings stay in place. Existing
  non-admin accounts need the new **Request books** permission ticked by an
  administrator before they can request a book.

## Stack

- Node.js 24, ES modules, **zero runtime dependencies**
- SQLite through Node's built-in `node:sqlite`
- Server-rendered HTML, no client bundle
- Docker image on `node:24-alpine`; the entrypoint drops to `PUID:PGID`
  (`99:100`, Unraid `nobody:users`) after preparing `/data`

## Quick start

```bash
# then open http://localhost:5057 and create the administrator
docker compose up --build
```

```bash
# plain Docker
docker build -t discovarr .
docker run --rm -p 5057:5057 -v discovarr-data:/data discovarr
```

```bash
# without Docker
npm start          # http://localhost:5057, database in ./data
npm test           # end-to-end HTTP tests
```

## Pulling the published image

Pushing to `main`, pushing a `v*` tag, or running the **Publish image** workflow
by hand on `main` builds and pushes `ghcr.io/daprkid/discovarr` to the GitHub
Container Registry. The package
is **public**, like this repository, so `docker pull` needs no login — which is
also what lets an Unraid Community Apps install pull it with no credentials.

```bash
docker pull ghcr.io/daprkid/discovarr:2.6.0
```

Tags are the bare version (`0.3.0`), `latest` for `main` pushes, manual runs on
`main` and tagged releases, and `sha-<commit>`. Pushes and manual runs on `main`
also publish the `main` tag. Every publish ends by pulling the tag it just pushed
anonymously, so a package that quietly went private fails the build instead of
the install.

Each published image carries its short commit hash and build time. Settings →
About and `/api/v1/health` show them, so an Unraid update can be checked against
the build that is actually running.

### Making a release

Run the **Release** workflow on `main` with a version bump (`patch`, `minor`,
`major`) or an exact version such as `2.1.0`, plus an optional short note. It
runs the tests, updates the version in `src/constants.js`, `package.json`,
`README.md` and the Unraid template, commits that change, tags it `v<version>`,
creates a GitHub release with generated notes, and starts the **Publish image**
workflow for that tag. `npm run version:check` confirms the version files agree
without changing anything.

### Updating

The tag is written into the `docker run` command, so a release is a new
container rather than a restart: pull the tag, remove the old container, and
start the new one against the same `/data`. Release notes quote this block
verbatim with the version swapped, which is why the port, PUID/PGID and volume
appear here as on the first install.

```bash
docker pull ghcr.io/daprkid/discovarr:2.6.0
docker stop discovarr && docker rm discovarr
docker run -d --name discovarr --restart unless-stopped \
  -p 5057:5057 -e PUID=99 -e PGID=100 \
  -v /mnt/user/appdata/discovarr:/data \
  ghcr.io/daprkid/discovarr:2.6.0
```

Nothing in `/data` is touched between versions; if a release ever needs a
migration, the release notes say so before this block. **1.2.0** is the first
one that upgrades the database itself: on first start it moves the schema to the
current version in a single transaction, and refuses a database written by a
newer release instead of half-reading it. Settings → Tasks → **Back up now**
takes a copy of the old one first if you want it. **2.0.0** adds the book catalogue
and the book sync: a 1.2.x database moves to schema 9 on first start, and
existing films, series, requests and settings stay in place. Existing non-admin
accounts need the new **Request books** permission ticked by an administrator
before they can request a book. **2.1.0** changes only the interface: the schema
stays at 9, so no data moves. **2.2.0** keeps the schema at 9 as well. **2.3.0**
moves the schema to 10 to add the Kindle send history table; existing data stays
in place and no setting is lost. **2.3.1** keeps the schema at 10 and only fixes
book covers. **2.4.0** moves the schema to 11 to add one Kindle email column on
each account; existing data and shared addresses stay in place. **2.5.0** moves
the schema to 12 to add the followed authors and actors tables; existing data
stays in place. **2.6.0** moves the schema to 13 to add follow settings and the
follow digest table; existing follows keep their place and default to upcoming
mode.

### First run

The image ships no accounts. On first start every page redirects to `/setup`,
where you create the administrator with an **email, username and password** —
the first account is always the admin. Sign in afterwards with the username (or
the email) and that password. Passwords need at least 8 characters, checked by
the server as well as the form.

If you would rather have the account created at boot, set `ADMIN_PASSWORD` (plus
optionally `ADMIN_EMAIL` and `ADMIN_USERNAME`) and the administrator is seeded
into the empty database instead; `/setup` then redirects to `/login`.
`SEED_DEMO_USER=true` additionally seeds `sam@discovarr.local` / `sam` while
bootstrapping, which is only useful for demos.

## Unraid

The container ships with a Community Apps template:

- `templates/discovarr.xml` — port `5057`, `/data` mapped to
  `/mnt/user/appdata/discovarr`, `PUID`/`PGID` defaulting to `99:100`, and
  optional `ADMIN_EMAIL`/`ADMIN_PASSWORD` for a hands-off first boot
- `ca_profile.xml` — the repository profile shown on the maintainer page

An Apps install is the same container as the `docker run` above, so updating it
is the same pull, stop, remove and run with the new tag.

Unraid has no restart-policy setting of its own, so the template puts
`--restart=unless-stopped` in `ExtraParams`, which is the **Extra Parameters**
box on the container form. Community Apps rebuilds the template it installs
from, so that box can arrive empty — check it before pressing Install, or open
Edit and paste the flag there afterwards. Once it is set, `docker inspect
Discovarr --format '{{.HostConfig.RestartPolicy.Name}}'` reports
`unless-stopped` and the container returns by itself after a crash or a Docker
daemon restart. Unraid's Autostart only covers array start, so the two work
together rather than replacing each other.

To submit, or to re-scan after changing the template, open
<https://ca.unraid.net/submit/new>, sign in with Unraid, add
`https://github.com/DaPrKid/Discovarr`, then run **Validate** and **Scan**.
Community Apps only accepts a public repository, and the template's image has to
pull without a login. Both hold here: the repository is public and the
`discovarr` package on GHCR is public. The publish workflow re-checks the
anonymous pull on every release, so the install cannot break silently.

## Features

- **Discover** — TMDB trending and multi-search once an API key is set, with a
  cached local image proxy (`/img/<size>/<file>`). Without a key the app runs on
  a seeded offline catalog instead of failing.
- **Books with or without Readarr** — a **Books** tab sits next to Discover. A
  Google Books API key fills it with books from the whole catalogue, and Apple's
  public audiobook search adds audiobooks; no second application is needed. The
  page is laid out like Discover: a **Browse** column with **Discover** (ebooks
  and audiobooks together), **Ebooks**, **Audiobooks** and **Recommendations**
  (by the authors this account asked for). The **Filters** column narrows the
  shelf by format, genre, release years and sort order. Every card carries its
  cover, author and year and the same **Request** button a film card does. The
  title page mirrors a film page and lists the author's other books, or the rest
  of the series, to request from there. A book that is not out yet appears on the
  calendar. When Readarr or Shelfarr is on as well, its shelf is mirrored in too,
  and a missing book is sent there when the request is approved. Editions of one
  work fold into one card, the book page lists every edition with what differs,
  and an **Available only** switch keeps the books already downloaded. The search
  box also takes an ISBN-10, ISBN-13 or ASIN. An available ebook carries a **Send
  to Kindle** button beside its Available badge. Books are not on TMDB, so they
  stay out of the Discover feed and their publisher, page count and series
  fields stay on book rows.
- **Sign in with Plex.** A Plex account can create its Discovarr account on the
  sign-in page, and picks its profile when the Plex account holds more than one.
  Off by default: any Plex account can complete that flow, so it is opt-in under
  Settings → Integrations rather than open sign-up on a fresh install.
  A profile with a Plex Home PIN has to enter that PIN before it signs in.
- **Title pages** — every card opens a page with the release date, rating,
  genres, runtime (or season and episode counts), description, top cast, and
  streaming, rental and purchase options for the configured region (JustWatch
  data via TMDB). Titles nobody has requested yet get a page too.
- **Settings sections** — General, Integrations, Books, Users, Notifications,
  Tasks, Logs and About each get their own tab, so the page stays readable as
  features grow. General, Integrations, Books, Notifications and Tasks each have
  one **Save** button at the top. General holds the application name, API keys
  (TMDB and Google Books), your API tokens, streaming services, Discovery and
  blocklist options, and the theme. Books holds the book email switch, the Kindle
  email addresses and the SMTP mail server they use. Signing in always opens
  Discover.
- **Browse** — a sidebar on Discover for Networks, Studios, Movie Genres, Series
  Genres and Recommendations (seeded by the titles you actually request).
- **Search that answers while you type** — Discover suggests titles, authors
  and actors with posters, year and availability, keyboard-navigable, and the
  plain search form still submits when JavaScript is off. The search waits three
  seconds after typing stops, then starts with one letter or more.
- **A denser Discover grid with pages** — a full poster wall per screen and
  Previous/Next paging over trending titles and search results.
- **Networks and studios** — the panel prints the common networks and studios as
  toggles, and its search reaches the rest of TMDB: a name it does not print,
  like BBC Two, is looked up as you type and comes back ready to tick. Networks
  come from TMDB's daily id export, cached under `/data/brands` for a week;
  studios use its company search.
- **Streaming services, not networks** — ABC and HBO are networks; Netflix,
  Prime Video, Disney+, Max, Shudder and the rest are streaming services, and
  they get their own searchable group on the Networks, Studios and genre pages,
  so films filter by service as well. A service filters by TMDB's watch provider
  for the configured region, so it finds everything available to stream there
  rather than only the shows that service produced. The panel prints the
  services in TMDB's own order for the region and searches the rest of that list
  as you type, so a smaller service is still one name away. A chosen service is
  named from that same list rather than a built-in id, so an id TMDB has since
  reused cannot mislabel the filter. The list is refreshed daily and kept under
  `/data/brands` like the network export, so a restart while TMDB is down still
  names services from the region's own list; the built-in shortlist answers only
  when there is no cache and no TMDB.
- **Play it where you already pay for it** — tick the services your household
  subscribes to in Settings → General and every title they carry gets the same
  ▶ Play button the Plex library gets, on the title page beside it: one click
  opens that exact title on Netflix, Disney+, Max or whichever service, not a
  search box. The poster on a browse card carries a ▶ pin too, so a grid reads
  the same way it does with Plex. A service is matched by name, so a cheaper
  "with ads" tier of the same service still counts, and the links are the ones
  the offers behind the where-to-watch panel publish for each service.
- **A filter panel on the browse pages** — the right-hand rail of Networks,
  Studios and the genre pages toggles genres, studios, networks and streaming
  services, then narrows further by year, minimum rating, vote count, original
  language and sort order.
  It applies as soon as a toggle changes and still works as a plain GET form
  without JavaScript. Discover itself is the grid alone.
- **Type switches** — Anime, Animation, Documentary, Reality, Kids and Talk show
  sit beside the genres. Anime is matched through its TMDB keyword, so it stays
  distinct from Animation.
- **Collections, not just films** — a switch in the filter panel groups the
  results into the collections they belong to, so a franchises-only browse reads
  as a wall of sets. The other filters still apply: a collection appears when one
  of its films matches.
- **Title pages with atmosphere** — a blurred still of the title itself tints the
  page background, and a cast member TMDB has no headshot for borrows a still
  from one of their own titles.
- **Series, season by season** — every season opens to its episodes with their
  descriptions and air dates, and a request covers all seasons or only the ones
  you tick.
- **Collections on the side** — a film that belongs to a series of films shows
  the whole collection beside the page, including the film you are on (marked,
  never requestable), with a tick box per film still missing and a select-all.
- **No duplicate requests** — a title already requested in Discovarr, already
  sitting in Radarr or Sonarr, or already playable in Plex shows a disabled
  "Already requested" button or an Available badge instead of a second request.
- **Request from anywhere** — the Request button on any card opens the same
  dialog as the title page, so the quality profile is chosen rather than
  assumed, and a watchlist entry can be requested without opening it first. The
  answer comes back to the card: it turns into a Requested badge where it stands,
  and the grid keeps its place instead of jumping to the requests page.
- **Watchlist** — save any title for later from its page, whether or not it is
  in the catalog yet, then work through it from the Watchlist tab.
- **Release calendar** — a real month grid, one box per day, with the films and
  series that arrive on that day inside it. It only shows titles already in your
  library and titles somebody has requested, so the grid is about this household
  rather than everything TMDB knows. Move between months with the arrows; today
  is outlined, and every entry links through to the full title page.
- **Calendar feed** — Settings → General → Your API tokens → Create calendar link mints a
  `/calendar.ics?token=…` URL for a phone or desktop calendar. The token is
  scoped to that feed, so a link that leaks into a log or a shared device cannot
  be replayed against the API, and revoking it stops the feed. It carries the
  next 120 days of releases plus your watchlist.
- **On a phone** — the four places you actually use sit on a bottom bar within
  reach of a thumb, the rest are one tap away under your name, tables become
  cards, and the calendar turns into a day-by-day list. Added to a home screen it
  installs with its own icon and a matching status bar instead of opening as a
  bookmark. On iPhone the home-screen icon follows the account's theme, the
  launch image matches the screen, and a note shows where **Add to Home Screen**
  is. Form fields do not zoom when tapped, buttons and tabs are thumb-sized, and
  Back closes an open sheet or dialog before it leaves the page. `docs/ios.md`
  holds the on-device checklist.
- **Hover previews** — hover or focus any title, poster or calendar entry and a
  card explains what it is about without leaving the page. The description is
  fetched once per title and remembered for the rest of the visit.
- **Six designs** — Midnight, Cinema (warm blacks and serif headings), Deep Teal,
  Enchanted Forest, Midnight Sapphire and Imperial Crimson. Each one repaints the
  page itself, not just the accent colour. The choice lives in Settings →
  General and is remembered in the browser, so it never flashes the wrong theme
  on load.
- **Collection pages** — a film's collection opens as its own page listing every
  part, which are already in your library and which are still missing, with a
  tick box per film and one button for the rest.
- **Activity** — one page for everything that happened after a request was
  approved: which requests are waiting for another automatic attempt and when,
  which have run out, and what Radarr and Sonarr are downloading right now with
  progress and an estimated finish.
- **A real backup** — Settings → Tasks downloads the SQLite database itself
  (`VACUUM INTO`, so it is consistent while the app is running and needs no
  `-wal` files). The same page keeps snapshots on disk: one every 7 days by
  default, the newest 7 kept, each one downloadable, and any of them — or a file
  from another machine — can be restored in place. A restore saves the database
  it replaces first, and leaves sign-in sessions alone so nobody is signed out.
  Treat a snapshot like a password: it holds the API keys and the SMTP password.
- **Trailers** — the Discover hero and title pages play a muted YouTube trailer in the page with a sound toggle and captions off. A title page still links to YouTube when TMDB has one.
- **API tokens** — create a named token in Settings → General → Your API tokens and call `/api/v1/…` with
  `Authorization: Bearer <token>`. The token is shown once, stored only as a
  SHA-256 hash, records its last use, and can be revoked without touching your
  password or sessions. A feed link is its own token: it reads the calendar and
  nothing else. A **TV token** is the middle case, for the Android TV app and
  anything else that keeps its credential in plain storage: it browses, searches
  and files requests, but cannot change the account, its password, its users or
  the settings.
- **Person pages** — every name in a title's cast opens that person's biography,
  dates and the full list of films and series they appear in. An actor page has
  a **Follow** button that sends a notification when a new film or series
  appears. Author pages have the same button for new books.
- **Followed authors and actors** — Settings → Tasks has a **Followed Authors &
  Actors** job. Each run checks the followed authors on Google Books and the
  followed actors on TMDB, then notifies the account once for each new book,
  film or series. Account → **Following** holds the per-follow mode, automatic
  request switch and Unfollow button; notifications can also send follow email,
  instant or as a daily summary.
- **Genre shelves** — the genre pages lead with titles from the busiest
  categories instead of a bare list of names.
- **Requests** — movies or individual seasons, duplicate and already-available
  protection, pagination and status filters.
- **Artwork cache with limits** — posters and backdrops are cached on disk, and
  the cache is pruned on a schedule against a size and an age limit (500 MB and
  60 days by default), least recently used first. A **Prune cache** button in
  Settings → Tasks applies the limits immediately. The **Cache** table on the
  same tab shows hits, misses, keys and sizes for each API cache, with a
  **Flush Cache** button.
- **Settings backup as a file** — every setting downloads as one JSON file,
  secrets blanked unless you ask for them, and that same file is picked again to
  restore it on another machine. Only known keys are written, and a blank secret
  in the file never clears a key you already have.
- **Diagnostics** — Settings → Tasks reports the database and write-ahead log
  size, artwork cache size, title, user and session counts, request counts by
  status, how each service is configured (never its credentials), and the last
  sync.
- **Sync that backs off** — a failing Radarr or Sonarr is retried after two
  minutes, then four, eight, and so on up to half an hour, with the error and
  the next attempt surfaced in Settings → Tasks instead of only in the log.
- **Approval workflow** — `pending → approved → completed`, or `declined` /
  `failed`. Media and season statuses track `requested`, `processing`,
  `partly available`, `available`.
- **Named profiles** — each Radarr/Sonarr profile pairs a name with a quality
  profile and a root folder, so "4K Movies" and "Kids" can point at different
  libraries. Profiles sit as bubbles inside the Radarr/Sonarr panel, each with
  an edit and a delete button and an on/off switch; a profile that is off is not
  offered on the request form. One is the default and requesters pick another
  per title. Approval dispatches with the chosen profile's quality and folder.
- **Plex** — point it at your Plex server and every card Plex can play is marked
  *Plex* with a **Play on Plex** button that opens the item in Plex Web. This
  checks the actual library, so a download that *arr reports but Plex lacks is
  not advertised as watchable. With Plex sign-in enabled, a profile's own Plex
  watchlist is copied into its Discovarr watchlist the first time it signs in;
  Settings → Integrations turns that off, and only titles Plex matched to TMDB
  can come across. The **Plex Watchlist Sync** job in Settings → Tasks is shown
  as disabled: Plex only shares the watchlist token while a profile signs in, so
  there is no token to use on a schedule.
- **Dispatch on approval** — approving adds the title to Radarr, Sonarr, Readarr
  or Shelfarr. Failures mark the request `failed` with the service's error, and
  can be retried.
- **Library sync** — every N minutes (default 30) the app reads the Radarr,
  Sonarr, Readarr and Shelfarr libraries, updates media and season statuses,
  imports titles it did not know about, and completes requests whose content
  arrived. Only the Plex, Readarr and Shelfarr libraries ticked in Settings →
  Integrations are read. Also runnable on demand.
- **Quotas** — per-user monthly limits for movies and series, plus a granular
  permission bitmask (request movies/series/books, auto-approve, manage
  requests, manage users, manage settings). Auto-approval is per account: tick
  **Auto-approve own requests** for someone and their requests go straight to
  the download service, while everyone else keeps waiting for review.
- **Notifications** — webhook (Discord-compatible `content`, plus structured
  fields) for new requests, approvals/declines and titles becoming available,
  and now email over SMTP too: STARTTLS, implicit TLS or a plain relay on the
  same host, with a **Send me a test message** button in Settings.
- **A bell in the header** — the bell opens a small panel with the latest
  updates over whatever page you are on, and a second click closes it again
  without navigating. Everything also lands in `/notifications`, with an unread
  count and a *mark all read* button.
- **Per-user notification choices** — each account decides whether email is
  wanted and which events matter (approved, declined, available); the bell
  always shows the account's own updates.
- **Bulk request management** — tick requests on the Requests page and approve,
  retry, decline or delete them in one post, with the outcome reported per
  request instead of failing the batch.
- **Background retries** — a failed dispatch is retried automatically after two
  minutes, four, eight and so on, up to a configured number of attempts, and
  only then is the requester told it failed.
- **Accounts** — first-run `/setup` page where the first account becomes the
  administrator, sign-in by username or email, self-service password change
  that revokes other sessions, and a Delete button per user in Settings that
  takes the account's sessions, requests and watchlist with it. Your own
  account and the last administrator cannot be deleted.
- **Audit log** — requests, approvals, dispatch failures, user and settings
  changes, sync runs, all visible on the settings page.
- **Security** — scrypt password hashes, server-side sessions, HttpOnly cookies,
  cross-site mutation blocking, login rate limiting.

### Settings tabs

General, Integrations, Books, Notifications and Tasks each have one **Save**
button at the top. A tab saves only its own fields, so saving General does not
clear Integrations.

- **General** — application name, TMDB and Google Books API keys, streaming
  services, Discovery and blocklist options, your API tokens, and the theme.
  Discovery options set the display language, the discover region and the
  languages to show. Blocklist options set the region, languages, tags and the
  page limit per tag, plus the **Hide Available**, **Hide Blocklisted** and
  **Hide Requested** switches.
- **Integrations** — one panel each for Radarr, Sonarr, Books and Plex. Every
  service, profile and library has an on/off switch. Plex libraries appear after
  the Plex URL and token are saved. Readarr folders appear after its connection
  is saved; Shelfarr shows Ebook and Audiobook switches. Only ticked libraries
  are read by the library sync.
- **Books** — the book email switch, the mail server (SMTP) shared with
  Notifications, a **Send a test message** button, and the list of Kindle email
  addresses with labels, a default address and a remove button.
- **Users** — roles, permissions, quotas and notification choices per account.
- **Notifications** — webhook and SMTP settings, with a test message button.
- **Tasks** — library sync interval, retry limit, artwork cache limits, database
  snapshot schedule, the **Jobs** table, the **Cache** table, **Run a sync now**,
  **Prune cache**, backup and restore, and diagnostics.
- **Logs** — the audit log.
- **About** — version, total media, total requests, data directory, time zone,
  support links and the current release.

The **Jobs** table lists every scheduled job with its type, next run, an **Edit**
dialog for the interval and an on/off switch, and **Run Now**. **Plex Watchlist
Sync** is listed as disabled because Plex only shares a watchlist token during
sign-in; the watchlist still copies at sign-in. The **Cache** table shows hits,
misses, key count and sizes for each API cache and has a **Flush Cache** button.

### Radarr and Sonarr

Enter the base URL and API key, then press **Save and test connection**. That
saves the settings, checks the service and, in the same click, pulls its root
folders and quality profiles. The first folder and profile are stored as the
default profile when the service has none yet.

Profiles are bubbles inside the Radarr and Sonarr panels: the service icon, the
name, its quality profile and root folder, and two buttons — the pencil edits the
bubble, the bin deletes it. **+ Add profile** opens a dialog with a name, the
quality profile to use, the root folder, and a *make this the default* checkbox;
the edit dialog is the same form, pre-filled, and can promote a profile to
default. The last profile cannot be deleted.

When more than one profile exists the title page shows a profile select, and the
choice is stored on the request, so approval dispatches with that profile's
quality profile and root folder. Requests without a pick use the default.
Settings saved before profiles existed are read as a single default profile, so
nothing needs re-entering after an upgrade.

### Google Books and audiobooks

Add a Google Books API key in Settings → General, under **API keys**.
The key is free from the Google Cloud console; the Books API must be enabled on
the project. With a key, opening **Books** loads new fiction, and the search box
looks up any title or author. Every visit also asks Apple's public audiobook
catalogue for unabridged titles (Apple needs no extra key), so audiobooks appear
beside books with an Audiobook label. Both are copied into the local catalogue,
so their detail pages, the calendar and the television read the same rows. The
Google Books API does not list audiobook editions, which is why that half comes
from Apple Books. The key can also be given as the `GOOGLE_BOOKS_API_KEY`
environment variable; a key saved on the settings page wins over it.

### Readarr and books

Readarr is optional. Turn it on in the same Integrations tab, under **Books**. Its folders and
profiles load exactly as Radarr's and Sonarr's do, and the library sync mirrors
`/api/v1/book` into the catalog as `book` rows. Books appear under **Books** next
to Discover in the navigation and on the television. The page carries the
shelf's own search and filters (format, genre, release years, sort), and
an unreleased book sits on its release month in the calendar and the `.ics`
feed. A book with a file is Available; one without a file can be requested, and
approval sets it monitored in Readarr and sends a `BookSearch`, which is what
makes Readarr look for a release. A catalogue row with no Readarr id is looked
up by title and author, added with the request's profile, and searched the same
way. Readarr holds ebooks only, so the catalogue
from Google Books fills the rest, and Apple Books supplies the audiobooks. A
book that both Readarr and Google Books know appears once, as the Readarr row,
so the request button stays available.

### Shelfarr and books

Shelfarr fetches book files itself: it searches the indexers, downloads a
release and imports it. Settings → Integrations has one **Books** panel: choose
Readarr or Shelfarr (only the chosen one is switched on), give it a base URL and
API key, and tick **Enable the book integration**. For Shelfarr, make the API
token under Settings → General → Your API tokens with the
`search:read,requests:write` scope. An approved book or audiobook is then added
to Shelfarr with an immediate search. Discovarr looks the book up on
`/api/books/lookup` first, then adds it on `POST /api/books` with `mediaType`
`ebook` or `audiobook` and `searchNow: true`. A book Shelfarr already has is only
made monitored. `/api/v1` on Shelfarr is its read-only Readarr shim, so Discovarr
does not use it for writes. When Shelfarr is off or not configured, books go to
Readarr as before.

The library sync also reads Shelfarr's `/api/books?filter=available`. A book
with a file on disk is marked **Available** in Discovarr, its request closes and
the requester is told. A book added straight in Shelfarr gets its own shelf row
the same way. The sync runs on the interval in Settings → Tasks.

### Send to Kindle

An available ebook gets a **Send to Kindle** button on its card and on its page,
beside the **Available** badge. The button shows while book email is on and
Readarr or Shelfarr is connected. Each account saves one Kindle email on its
**Account** page. An ordinary account sends only to that address. The admin
sees every account email under **Settings → Books → Account emails**, and a
picker beside **Send to Kindle** switches between every account email and the
shared addresses. The button reads **Sending…**, then **Sent** or **Failed**,
and the failure reason is in its tooltip.

Set it up in **Settings → Books**:

1. Turn on **Allow books to be sent by email** and press **Save**.
2. Fill in the mail server (SMTP) fields. They are the same mail settings as
   Settings → Notifications. Press **Send a test message** to check them.
3. Each account adds its one Kindle email on the **Account** page, with a
   **Save Kindle email** button and a **Remove email** button. Saving again
   replaces the address.
4. Optionally add shared Kindle addresses under **Settings → Books → Shared
   addresses**, with an optional label. Mark one as the default; the admin can
   pick it beside **Send to Kindle** and it is the admin fallback when the admin
   has no account email.
5. For Readarr, if Discovarr's container sees Readarr's book library under a
   different path, enter the **Book folder** Discovarr can read. Discovarr maps
   Readarr's reported path and file name into that folder.
6. Turn on **Send a requested book to Kindle when it becomes available** to
   email a requested ebook to the requester's own Kindle email as soon as the
   library sync finds the file. Each automatic send logs and notifies.
7. In your Amazon account, add the From address to the Approved Personal
   Document E-mail List, and use the `@kindle.com` address as a recipient.

A send picks the EPUB file when the source has one, then PDF, DOCX, TXT, RTF or
HTML, and emails it as an attachment. Shelfarr downloads are fetched through
its API; Readarr files are read from the path Readarr reports or from the Book
folder. A file over 50 MB, which is Kindle's mail limit, is refused with a
message. Each send writes a pending, sent or failed line to the audit log and
to your notifications, and appears in **Send history** in Settings → Books with
book, address, file, size, status and time. A failed send has a **Retry**
button that sends it again to the same address.

### Book editions, ISBN and ASIN

Editions and duplicate listings of one work fold into a single card on the
Books shelf, with the plain main edition or an available row on top. Requests
and library state from every edition travel with the card. A book page lists
the other editions in **Editions of this book**, with each edition's label,
year, pages and status. Opening another edition shows its own cover and
description, and says what is different, such as a different release year,
page count or publisher, with a link back to the main edition.

The Books search box accepts an ISBN-10, ISBN-13 or Kindle ASIN, bare or with a
label such as `ISBN 978…` or `ASIN: B0…`. Google Books is asked first, Apple
Books answers ASIN and audiobook lookups, and Open Library answers a lookup
neither knows. Open Library needs no API key and finds Kindle ASINs through
their Amazon edition ids. Only the matched book is shown. A number with a
broken checksum is searched as plain text, like any other word.

On a phone browser that supports `BarcodeDetector` and a camera, **Scan
barcode** beside the Books search opens the rear camera. Point it at the EAN-13
ISBN barcode on a book's back cover and the search starts with that number.
Browsers without a barcode reader, including iOS Safari, hide the button and
keep the search box for manual entry.

The top bar search box on desktop (and the Discover search box on a phone)
searches films, series, books, authors and actors together. Its suggestions list
book matches first, then matching authors and actors, and an ISBN or ASIN query
finds the named book. A matching author card opens the author page. The search
starts after three seconds of no typing, including after one letter.

### Plex

Enter the Plex URL (`http://192.168.1.20:32400`), the token and press **Save and
test connection**. The token is the `X-Plex-Token` value in any item's
`Get Info → View XML` link in Plex Web. Matching is by TMDB id, so it works with
either the new Plex agent or the legacy one, and the deep link opens
`app.plex.tv` on the right server and item. After the URL and token are saved,
**Settings → Integrations** lists the Plex movie and show libraries with a
switch for each; only the ticked libraries are read.

Plex sign-in copies a profile's watchlist when that profile signs in. The
**Plex Watchlist Sync** job is listed in Settings → Tasks as disabled, because
Plex only gives the watchlist token during sign-in; there is no stored token for
a scheduled run.

## Push notifications

A phone or desktop browser can notify you when a request is approved, declined
or arrives, even with the app closed. Turn it on in **Account → Push
notifications**; the switch is per device, and which events arrive follows the
checkboxes in the same panel.

Nothing has to be installed or signed up for. The server creates its own VAPID
key pair on first use, keeps it in the database, and encrypts every message to
that browser's own key, so the push service only relays ciphertext. Devices the
push service reports as gone are dropped automatically.

Two things are required:

- **HTTPS.** Browsers only allow notifications in a secure context, so reach
  Discovarr through a reverse proxy with TLS instead of `http://192.168.x.x:5057`.
  `http://localhost` is the exception.
- **On iPhone**, add the app to the home screen first (iOS 16.4 or newer): Safari
  only offers notifications to an installed app.

## Running as a specific user (Unraid, LinuxServer-style)

The container starts as root, fixes ownership of `/data`, then runs the app as
`PUID:PGID` — `99:100` by default, so a standard Unraid appdata share works
without manual `chown`:

```bash
docker run -d --name discovarr -p 5060:5057 \
  -e PUID=99 -e PGID=100 \
  -v /mnt/user/appdata/discovarr:/data \
  --restart unless-stopped ghcr.io/daprkid/discovarr:2.6.0
```

If you prefer to run the process without root at all, start the container with
`--user 99:100` yourself and the entrypoint skips the privilege drop. Files are
created with `umask 002` so the group can write them.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `5057` | Listen port |
| `HOST` | `0.0.0.0` | Listen address |
| `DATABASE_FILE` | `./data/discovarr.db` | SQLite file (image: `/data/discovarr.db`) |
| `IMAGE_CACHE_DIR` | `<database dir>/images` | TMDB artwork cache |
| `BACKUP_DIR` | `<database dir>/backups` | Where the scheduled database snapshots are written |
| `RESTORE_MAX_MB` | `512` | Largest snapshot accepted by the restore upload |
| `ADMIN_PASSWORD` | unset | Bootstrap only: create the first administrator at boot instead of using `/setup` |
| `ADMIN_EMAIL` | `admin@discovarr.local` | Bootstrap admin email (used with `ADMIN_PASSWORD`) |
| `ADMIN_USERNAME` | `admin` | Bootstrap admin username (used with `ADMIN_PASSWORD`) |
| `SEED_DEMO_USER` | `false` | Bootstrap only: also seed the demo user `sam@discovarr.local` |
| `SESSION_TTL_HOURS` | `168` | Session lifetime |
| `COOKIE_SECURE` | `false` | Force the `Secure` cookie flag (auto behind `x-forwarded-proto: https`) |
| `COOKIE_SAMESITE` | `lax` | `lax`, `strict` or `none`; `none` needs HTTPS and suits embedded previews |
| `LOGIN_RATE_LIMIT` | `8` | Failed logins allowed per window |
| `LOGIN_RATE_WINDOW_MINUTES` | `15` | Rate-limit window |
| `TRUST_PROXY` | `false` | Count rate-limited requests by the client in `X-Forwarded-For`. Only enable it when a reverse proxy you control sits in front |
| `FRAME_ANCESTORS` | `'self'` | CSP `frame-ancestors` source list. Set a parent origin to embed Discovarr in another page |
| `PUID` | `99` | UID the app runs as inside the container (Unraid `nobody`) |
| `PGID` | `100` | GID the app runs as (Unraid `users`) |
| `TMDB_API_KEY` | unset | Fallback when no key is saved in settings |
| `JUSTWATCH_URL` | `https://apis.justwatch.com/graphql` | Where the per-service play links are looked up |
| `DEMO_AUTO_LOGIN` | unset | Preview only: sign every request in as this email. Never set publicly. |

Everything else (TMDB key, Sonarr/Radarr URLs, keys, root folders, quality
profiles, sync interval, webhooks, app name, auto-approve) lives in the database
and is edited on the Settings page.

## API

Session cookie from `POST /api/v1/auth/login`, or a personal token from
Settings → General → Your API tokens sent as `Authorization: Bearer <token>`; `filter`/`page`/`take` where
relevant. Admin-only endpoints require the matching permission. The iCalendar
feed at `/calendar.ics` takes the same header, or its own calendar-scoped token
as `?token=` for clients that cannot send one. A TV token authenticates the same
way but is refused by `POST /auth/password`, `PATCH /users/:id`,
`PUT /settings` and `POST /sync`, which change the account rather than use it.

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/health` | Liveness, version, TMDB state, last sync |
| `POST` | `/auth/login` · `/auth/logout` | `{ username, password }` — the username or the email |
| `GET` | `/auth/me` | Current user |
| `POST` | `/auth/password` | `{ currentPassword, newPassword }` |
| `GET` | `/search?query=&type=` | TMDB search |
| `GET` | `/media?type=&q=` | Local catalog |
| `GET` | `/media/:id` | Title, seasons, requests |
| `PATCH` | `/media/:id` | Marks the title available; the body is ignored |
| `GET` | `/request?filter=&page=&take=` | Admin sees all |
| `POST` | `/request` | `{ mediaId }`, `{ mediaType, tmdbId }`, optional `seasons`, `qualityProfileId` or `profileIndex` |
| `POST` | `/request/:id/approve` | Approves and dispatches |
| `POST` | `/request/:id/decline` | |
| `POST` | `/request/:id/retry` | Re-dispatch a failed request |
| `DELETE` | `/request/:id` | Owner or manager |
| `POST` | `/sync` | Run a library sync now |
| `GET`/`PATCH` | `/users`, `/users/:id` | Roles, permissions, quotas |
| `GET`/`PUT` | `/settings` | Admin |
| `GET` | `/services/:kind/options` | Root folders and quality profiles |

## Layout

```
discovarr/
├── Dockerfile            # node:24-alpine, non-root, healthcheck, /data volume
├── docker-compose.yml
├── discovarr-tv/         # Android TV client: Kotlin/Compose, its own Gradle build
├── docker/entrypoint.sh  # chowns /data, then drops to PUID:PGID
├── public/styles.css
├── tests/lifecycle.test.js
├── tests/services.test.js   # *arr client and profile dispatch against a fake service
├── tests/setup.test.js
└── src/
    ├── server.js         # bootstrap, static files, /img proxy, error pages
    ├── pages.js          # server-rendered routes
    ├── api.js            # /api/v1
    ├── core.js           # lifecycle, quotas, permissions, dispatch, audit
    ├── sync.js           # library reconciliation + scheduler
    ├── services.js       # Radarr/Sonarr/Readarr/Shelfarr client
    ├── bookcatalog.js    # Google Books, Apple Books and Open Library catalogue
    ├── bookident.js      # ISBN-10, ISBN-13 and ASIN parsing
    ├── kindle.js         # Send to Kindle emails, addresses, auto-send, history and status
    ├── plex.js           # Plex library check and deep links
    ├── watch.js          # service play links for the titles a household owns
    ├── tmdb.js           # metadata client
    ├── images.js         # cached artwork proxy
    ├── notifications.js  # webhooks
    ├── ratelimit.js      # login throttling
    ├── db.js             # schema, migrations, seed, SQL access
    ├── auth.js           # sessions, permissions
    ├── http.js           # router, body parsing, same-origin guard
    ├── views.js          # HTML components
    ├── constants.js      # statuses, permissions, settings defaults
    ├── passwords.js      # scrypt hashing
    └── config.js         # environment configuration
```

The TV client in `discovarr-tv/` is a separate build (`./gradlew assembleDebug`)
and has its own workflow, so a broken Gradle file fails on its own rather than in
the Node suite.

`cache.js` (artwork cache limits), `diagnostics.js` (the Tasks tab snapshot),
`mail.js` (a small SMTP client), `retry.js` (background dispatch retries) and
`settingsfile.js` (settings export and import) carry the maintenance and
notification work.

## Tests

`npm test` boots the real server on a free port against a temporary database and
exercises login, permissions, quotas, request/approval/dispatch, retry,
the calendar month grid, the watchlist, collections, API tokens, the activity
page, the database download, the iCalendar feed, SMTP over implicit TLS and STARTTLS (with a
certificate generated for the run, including a test that an untrusted one is
rejected),
pagination, password change, CSRF rejection and the image proxy guard. The
services suite runs a stand-in Radarr that rejects a wrong API key and records
the POST it receives, which covers connection testing, folder and profile
loading, named profiles (adding, editing and dispatching with a non-default one),
the tabbed settings page and sign-in landing on Discover. A stand-in Plex
provides an identity, two libraries and one item, which covers the availability
badge, the play deep link and the browse sidebar. A stand-in JustWatch covers the
streaming play buttons: a link per ticked service, rentals left out, and a link
that is not a web address never rendered. The book and Kindle tests cover
edition grouping, ISBN and ASIN search, the Books settings tab, the Send to
Kindle button, the address picker, the attached email with its pending, sent
and failed states, Send history with Retry, auto-send when a requested book
arrives, Readarr files through a local Book folder, the one search box with
books in its suggestions, and the barcode scanner markup. The follow tests
cover author and actor results in Discover and its suggestions, the Follow and
Following buttons, new-book and new-title notifications, and the three-second
autosearch. The extra follow tests cover typo-tolerant search, the Account
Following panel, upcoming and all modes, edition grouping, automatic requests,
follow email and daily digest, notification Request buttons, follow shelves and
the follow API with a TV token.

## Limitations

- Single container, single writer: SQLite in WAL mode, no external database.
- **The streaming play buttons depend on JustWatch.** TMDB names the services
  but returns one JustWatch page for all of them, so the per-service links come
  from JustWatch's public catalogue — a dependency that is not TMDB, Plex or the
  *arrs, and one that could change without notice. A lookup is capped at two
  seconds and cached per title for a day, and a slow or broken catalogue costs
  the button, not the page: everything else, including the where-to-watch panel,
  keeps working. Settings → Tasks → Diagnostics reports the endpoint, the cap,
  the cache size and how the last lookup went, so a break shows up there rather
  than only as buttons that quietly stopped appearing.
- Notification email is plain text from one SMTP account; there is no per-user
  mail server or mailing-list management.
- Dispatch assumes Radarr/Sonarr v3 APIs and Readarr's `/api/v1` API; Shelfarr uses its native `/api`. Failures surface verbatim in the note.
- The seeded catalog is demo data, used only when TMDB is not configured.
