# Feedback from the browser extension

The crew Chrome extension lets you click an element on one of your pages, say what is wrong, and
send it to crew with a cropped screenshot, the element's selectors, HTML, styles and the page's
console errors. crew keeps each note until you send it to the queue, where it becomes units like any
plan. Nothing here starts a run, and crew never edits a registered repo's checkout.

## Connect the extension (5 steps)

1. Start the work app: `crew` (or `crew app`). It listens on `http://127.0.0.1:4791`.
2. Open the **Feedback** tab (`http://crew.localhost:4791/#/feedback`) and the **Connect the extension** box.
   Click Copy on the token. From a terminal: `crew feedback token`.
3. In the extension's options paste the token (the extension stores it once). The extension's id is on
   `chrome://extensions`. Pin the id in crew: put it in the box's field and press **Connect**, or run
   `crew feedback extension <id>` (32 letters a to p).
4. Tell crew which project a page belongs to. Pages of `localhost:5173` map to `meadow`:
   `crew feedback map localhost:5173 meadow`. The page also offers it when you pick a project for an
   unassigned note. A registered repo whose name is in the host (e.g. `meadow.localhost`) is matched
   without a mapping. An item with no project is "unassigned".
5. Point at something on a page and send. It appears in the Feedback tab (a badge counts the new ones).

## The guard, and why it is separate

Every other POST route needs `x-crew: 1` and an `Origin` equal to `http://<host>`; a Chrome extension
sends `Origin: chrome-extension://<id>`, so it would get 403. Four routes (the three feedback routes and `POST /api/tour`) get a separate, narrower way in:

- the request's Origin is the app's own (or absent), **or** exactly an extension origin pinned in
  `feedback.json` `extensionOrigins`. No wildcard, no web-page origin, ever;
- `x-crew: 1` is present;
- `x-crew-token: <token>` matches `~/.crew/feedback-token` (constant-time compare). The app's own page
  needs no token (same origin, `x-crew: 1`);
- the Host check (`crew.localhost`, `localhost`, `127.0.0.1` on the port) still applies;
- CORS is answered only for a pinned extension (preflight included); other origins get 403.

The guard on all other routes is unchanged.

## The contract

Base `http://127.0.0.1:4791`. Headers: `x-crew: 1`, `x-crew-token: <token>`.

`POST /api/feedback` creates one item. The extension makes the `id` (uuid); a retry with the same id
updates the same item. Body cap 8 MB here (4 MB on every other route); screenshot 1.5 MB.

```json
{
  "id": "uuid",
  "kind": "feedback",
  "category": "bug | design | copy | idea",
  "severity": "low | normal | high",
  "comment": "text written by the user",
  "page": { "url": "", "title": "", "origin": "", "viewport": {"w": 0, "h": 0}, "scroll": {"x": 0, "y": 0}, "dpr": 1 },
  "target": {
    "selectors": ["best first: data-testid, id, aria, then css path"],
    "tag": "", "text": "visible text, 300 chars max",
    "html": "outerHTML, 2000 chars max",
    "bbox": {"x": 0, "y": 0, "w": 0, "h": 0},
    "component": "React component name if found, else null",
    "styles": {"color": "", "font-size": ""}
  },
  "screenshot": "data:image/jpeg;base64,… (cropped around the target)",
  "console": [{"level": "error", "text": "", "t": "ISO"}],
  "createdAt": "ISO"
}
```

`kind` is `feedback`, `insight` or `tour`; for the last two `target` and `screenshot` are optional and
`comment` carries the finding. Page text and HTML are kept as plain strings and never rendered as HTML.
Response: `{ "ok": true, "id": "…", "repo": "meadow" | null, "status": "new" }`.

`GET /api/feedback-config` → `{ "repos": [{ "name", "origins": ["localhost:5173"] }], "version": 1 }`:
which project a page belongs to.

`GET /api/feedback-status?ids=a,b,c` (up to 500) → `{ "items": { "a": { "status": "new|queued|working|landed|dismissed", "unit": "id or null", "repo": "name or null" } } }`:
the state of pins on the page.

Errors: `{ "error": "…" }` with 400 (bad shape), 403 (origin, `x-crew` or token), 404, 405, 413 (too large).

## Files in `~/.crew`

| file | holds |
|---|---|
| `feedback-token` | the extension's secret, mode 0600, made on first use |
| `feedback.json` | `{ "origins": { "localhost:5173": "meadow" }, "extensionOrigins": ["chrome-extension://<id>"] }` |
| `feedback/<id>.json` | one item: the contract's fields without the image, plus `screenshotPath`, `repo`, `status`, `receivedAt`, and `plan` once sent |
| `feedback/<id>.jpg` | its screenshot |
| `tours/<id>.json` | one guided tour from the extension: the contract's fields plus `repo`, `status`, `receivedAt`, and `plan` once added |

`feedback.json` also holds `trackerSnippet`: a string (default empty) you set once, the line that loads the tour player (Feedback tab, tours box). It is copied into a tour's plan.

The mapping is not written into a repo's `.claude/project.json`.

## From note to unit

Statuses: `new` → `queued` → `working` → `landed`, or `dismissed` (Reopen puts it back). Send to crew
(the Feedback tab, or `crew feedback send`) writes **one plan per project** to `~/.crew/plans/`
(`# Feedback: <repo>, N items`, one section per item with its page, selector, HTML, console and a
screenshot path, plus your optional note) and cuts it into units with the normal plan flow, matched to
the repo by its path. Queued/working/landed are then read from that repo's queue. Dismissed items and
items already sent are skipped. The units wait for a run like any other.

## Commands

```
crew feedback [--json]                     every item: id, project, status, start of the comment
crew feedback token                        the token (made on first use)
crew feedback extension <id>               pin the Chrome extension id allowed to send
crew feedback map <host:port> <repo>       pages of that origin belong to the repo (re-homes its unassigned items)
crew feedback send <repo> [ids…] [--note "…"]   the repo's new items (or those ids) → one plan → units (takes minutes)
```

## Insights

An insight is a finding from real usage (rage click, dead click, drop-off) that the extension sends
with `POST /api/feedback` and `kind: "insight"`; there is no new route or field, extra detail is in
`comment`. Accessibility and network findings arrive as lines of `console` starting with `[a11y]` or
`[network]` (level `warn` or `error`). Insights share the one list and the status model above; they
show an **Insight** label and an Insights filter on the Feedback tab. `crew feedback` lists them and
`crew feedback send <repo>` queues them (a plan headed `# Insights: <repo>, N items` when all are insights).

The collector that watches usage lives outside crew. It never calls crew: only the extension delivers
its findings, so crew still accepts calls only from the pinned extension.

## Guided tours

`POST /api/tour` stores one tour. Same guard as the feedback routes (`x-crew: 1`, `x-crew-token`, pinned
extension origin); body limit 1 MB. The extension makes the `id`; the same id updates the same tour.

```json
{
  "id": "uuid",
  "name": "checkout intro",
  "origin": "localhost:5173",
  "urlPatterns": ["http://localhost:5173/checkout*"],
  "steps": [{ "selectors": ["…"], "title": "", "body": "", "placement": "top | bottom | left | right", "waitForClick": false }],
  "createdAt": "ISO"
}
```

Response: `{ "ok": true, "id": "…", "repo": "name" | null }`; `repo` comes from `origin` like feedback items.
Tours are kept in `~/.crew/tours/<id>.json`. Names and step text are shown as plain text; crew never
runs or renders a tour.

To add one to a project: open the **Feedback** tab, find the tour, pick the project and press **Add to
the project** (or `crew tours send <repo> <id>`). That writes one plan (sending twice still makes one)
and queues it; the unit commits the tour as `tours/<slug>.json` (or the folder the repo's `CLAUDE.md`
names) and adds the `trackerSnippet` line. With no snippet set it adds only the file and says so.
Move and Remove are on the page.

## Commands

```
crew tours [--json]                        every tour: id, project, name, step count
crew tours show <id> [--json]              one tour's steps (an id prefix works)
crew tours send <repo> <id>                add the tour to the repo: one plan → units
```
