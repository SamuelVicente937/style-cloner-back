# Style-Cloner API

NestJS API that reads a live website's computed styles and turns them into reusable design tokens: a classified color palette, typography, spacing, radii and shadows, exported as `tokens.css` and `tokens.json`.

The web client lives in the sibling repository [style-cloner-front](https://github.com/SamuelVicente937/style-cloner-front).

## What it does (and what it doesn't)

Style-Cloner extracts a site's **design system**, not the site itself.

- **Does:** opens the URL in a real headless browser (Puppeteer), samples up to 25 elements per selector (`body`, `h1`–`h6`, `p`, `a`, `button`, `header`, `nav`, `main`, `section`, `article`, `footer`, `div`), reads their computed `color`, `background-color`, `border-color`, `box-shadow`, `font-family`, `font-size`, `font-weight`, `margin`, `padding` and `border-radius`, and asks Groq to assign each color a semantic role (`primary`, `background`, `text`, …).
- **Doesn't:** copy HTML, layout, images, icons, font files or scripts; capture `:hover`/animation/responsive states; crawl other pages of the site; or access pages behind a login.

## Pipeline

```text
POST /api/analyze
  └─ scraper    Puppeteer, networkidle2, 30 s timeout
  └─ parser     PostCSS + colord: dedupe and normalize values
  └─ groq       classify palette colors into roles (openai/gpt-oss-20b)
  └─ generator  build tokens.css + tokens.json into a ZIP (kept 15 min)
GET /api/download/:id
```

Groq output is validated against the submitted palette and retried up to 3 times. If every attempt fails, the API answers `502` with a user-facing message.

## Requirements

- [Bun](https://bun.sh) (the repo uses `bun.lock`)
- A [Groq API key](https://console.groq.com/keys)
- Chromium is downloaded by Puppeteer on install

## Setup

```bash
bun install
cp .env.example .env   # then set GROQ_API_KEY
bun run start:dev      # http://localhost:3000
```

| Variable       | Default                 | Description                                                                 |
| -------------- | ----------------------- | --------------------------------------------------------------------------- |
| `GROQ_API_KEY` | none (required)         | Groq API key used to classify the palette.                                  |
| `PORT`         | `3000`                  | Port the API listens on.                                                    |
| `FRONTEND_URL` | `http://localhost:5173` | The single browser origin allowed by CORS. No trailing slash or path.       |

CORS is not authentication and does not validate scrape targets.

## API

### `POST /api/analyze`

```json
{ "url": "https://example.com" }
```

Response:

```json
{
  "url": "https://example.com",
  "palette": [{ "hex": "#2f5bff", "role": "primary", "variable": "--color-primary" }],
  "typography": { "families": ["Inter"], "sizes": ["16px"], "weights": [400, 700] },
  "spacing": ["8px", "16px"],
  "radii": ["4px"],
  "shadows": [],
  "downloadUrl": "/api/download/3f2b8c1e-8d4a-4c7b-9e2f-1a2b3c4d5e6f"
}
```

`downloadUrl` is relative to the backend origin, not the frontend origin.

### `GET /api/download/:id`

Returns `style-tokens.zip` with `tokens.css` and `tokens.json`. The link expires 15 minutes after the analysis; afterwards it returns `404`.

`/` has no route and returns `404`.

## Scripts

| Command              | What it does                          |
| -------------------- | ------------------------------------- |
| `bun run start:dev`  | Start in watch mode                   |
| `bun run build`      | Compile to `dist/`                    |
| `bun run start:prod` | Run the compiled build                |
| `bun run test`       | Unit tests (Jest)                     |
| `bun run test:e2e`   | End-to-end tests over HTTP            |
| `bun run test:cov`   | Unit tests with coverage              |
| `bun run lint`       | ESLint **with `--fix`** (mutates files) |
| `bun run format`     | Prettier write                        |

### Verification

```bash
bun run build
bunx --no-install tsc --noEmit --incremental false
bunx --no-install eslint "src/**/*.ts" "test/**/*.ts"
bun run test -- --runInBand --coverage=false
bun run test:e2e -- --runInBand
```

The production build excludes specs, so run the separate typecheck. Unit and e2e tests mock Puppeteer and Groq; passing them does not verify live scraping or API credentials.

## Project structure

```text
src/
  analyze/     POST /api/analyze and GET /api/download/:id
  scraper/     Puppeteer style sampling
  parser/      value normalization and deduplication
  groq/        palette role classification
  generator/   tokens.css / tokens.json and the temporary ZIP registry
  configure-app.ts  CORS setup shared by main.ts and e2e tests
test/          e2e specs
```
