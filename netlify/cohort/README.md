# Cohort film picker

`/cohort` lets the people you choose put six films on the logo's reels and ask your PC for a new render.

```
browser  --stills, "render these six"-->  /api/cohort (Netlify Function)  <--"any work?"--  renderer on the PC
                                                   |                       --stills-->
                                             Netlify Blobs                 <--progress, finished video--
```

- **Page:** `public/cohort/`, plain HTML, CSS and JavaScript. It isn't part of the React bundle, so visitors to the rest of the site never download it.
- **API:** `netlify/functions/cohort.mjs` is the entry point. The rules are in `netlify/cohort/api.mjs`, tested by `node --test netlify/cohort/api.test.mjs`.
- **Films:** the browser takes 120 stills (five seconds at 24 a second, which is what one reel holds) and sends only those. The film file itself is never uploaded.
- **PC:** it makes outgoing requests only. A job holds six film ids and `preview` or `full`, nothing else.

## Turning it on

Until these three settings exist in Netlify, every request is refused and the page says it isn't set up.

1. Run `node netlify/cohort/make-codes.mjs Dylan "Another Person"`.
2. Add `COHORT_PEOPLE`, `COHORT_SECRET` and `COHORT_MACHINE_HASH` in Netlify under Project configuration > Environment variables, then redeploy.
3. Give each person their code, and keep the machine key for the PC.

To remove someone, delete their name from `COHORT_PEOPLE` and redeploy. That also ends their sign-in.

## Limits

60 films, 3 renders waiting, and the last 12 renders kept. Files travel in 4 MB parts, because Netlify accepts about 4.5 MB of binary per request. The PC asks for work once a minute, which is about 43,000 function calls a month.
