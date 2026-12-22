# Don't let go

A live multiplayer browser game you play with one finger. Hold the circle, follow it, and outlast everyone else who is playing.

**Play:** https://dont-let-go-orcin.vercel.app

![Don't let go](og-arena.png)

## How to play

1. Open the link. You get a random name, such as *Silver Lantern*. No account needed.
2. Press the circle and keep holding. It moves, and it gets faster.
3. Two attacks appear beside you from time to time. Slide to one without lifting your finger, then get back to your circle.
4. Lift your finger, or stay off the circle for more than about a second, and you are out.

| Attack | Effect on your rival, for 3 seconds |
| --- | --- |
| Dark | The screen goes black and their circle fades in and out |
| Shrink | Their circle gets smaller |
| Rush | Their circle moves faster |

An attack goes to the rival with the highest score.

**Score:** 1 point per second, 5 per attack caught, 10 per knockout. A knockout is a rival who drops out within 5 seconds of your hit.

**On a keyboard:** hold Space and steer with the arrow keys.

## Tech

- **Front end:** plain HTML, CSS and JavaScript in one file, drawn on a canvas. No framework and no build step.
- **Back end:** one Vercel Function with no dependencies.
- **Data:** Upstash Redis, through its REST API.

```
index.html       the game
api/hold.js      players, attacks, scores
og-arena.png     link preview image
favicon.svg
package.json     marks the project as ES modules
```

## How the live part works

There are no WebSockets. While you play, the page sends your position and score about every 1.2 seconds. The reply holds the other players and any attacks aimed at you. Movement between updates is smoothed in the browser, so rivals appear a second or two behind.

| Request | What it does |
| --- | --- |
| `GET /api/hold` | Who is playing, recent rounds, today's top 5, total rounds |
| `POST /api/hold` with `act: "start"` | Joins the arena |
| `POST /api/hold` with `act: "beat"` | Sends your state, and an attack if you caught one |
| `POST /api/hold` with `act: "stop"` | Leaves and saves the score |

A player who stops sending updates disappears after 5 seconds. The daily board resets at midnight UTC.

## Deploy your own

1. Import this repository in Vercel. Set the framework preset to **Other** and leave the build command empty.
2. In the project, open **Storage**, create an **Upstash Redis** database, and connect it to the project. This adds `KV_REST_API_URL` and `KV_REST_API_TOKEN`.
3. Redeploy.
4. Open `/api/hold`. You should see JSON that starts with `{"live":`.

The link preview tags at the top of `index.html` contain the site address. Change them to yours.

### Run it locally

Create `.env.local` with your own database values, then start the dev server:

```bash
KV_REST_API_URL=...
KV_REST_API_TOKEN=...
```

```bash
npx vercel dev
```

Never commit `.env.local`. It is already in `.gitignore`.

## Privacy

- No accounts, no chat and no typed text. Names are picked from a fixed word list.
- A random ID and your name are kept in your browser, so you stay the same player when you come back.
- IP addresses are not stored. A hash of the address is kept for one minute, to limit how many rounds one network can start.

## Known limits

- The browser reports its own score. The server caps it by the time really played, which blocks impossible scores but not every form of cheating.
- Each player makes several database calls per update, so a large crowd will use up a free database plan quickly.
