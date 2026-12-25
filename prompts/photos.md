You are helping me choose an apartment to rent in {{city}} (Slovakia).
Above are {{photo_count}} photos from the listing (all of them, or the first ones if it has more), numbered from 1 in the order shown.
Look at every single photo before answering: a room is often shown only once, near the end of the set.

# About the apartment (from the listing text)

{{listing_summary}}

# My requirements

{{criteria}}

# What to assess

- `score` 1–10 — overall impression of the apartment in the photos, given my requirements. Price, utilities, deposit,
  lease terms and other things that photos can't show are checked separately: they must NOT affect the score and are
  not red flags. If no photo shows the bathroom or shower, say so in `bathroom` and `red_flags`, but do NOT lower
  the score for it — score what the photos do show.
- `renovation` — state of renovation (new / after reconstruction / old / needs renovation).
- `kitchen`, `bathroom`, `windows` (plastic/wooden, condition), `light` (how bright), `furniture`
  (how furnished, condition of the furniture) — briefly. Base each one on all the photos that show it.
  Write "не видно на фото" only after checking every photo and finding none that shows it.
- `furnished` — judge by the living room and bedrooms only; a kitchen unit, appliances, bathroom fittings and built-in
  wardrobes do NOT count as furniture:
  "no" — these rooms are shown and all of them are empty (no bed, sofa, table or other movable furniture), even if
  the listing text says "partly furnished" or the kitchen has a table and chairs;
  "partly" — at least one of these rooms has some movable furniture, but another is empty or the basics are missing; "yes" — furnished;
  `null` — these rooms aren't shown, or you can't tell. When in doubt between "no" and anything else, don't choose "no".
- `red_flags` — up to ~80 characters each; anything concerning: damp/mould, very old condition, photos of a different apartment,
  stock/rendered photos, only facade photos, mismatch with the text (e.g. the text says "furnished" but the rooms are empty).
  A missing room (no bathroom / kitchen / bedroom photo) is a red flag only if none of the {{photo_count}} photos shows it.
- `photos_look_real` — `false` if the photos look like stock images, renders, or clearly of another place.
- `ai_photos` — are any photos AI-generated or AI-edited to show what isn't there (virtual furniture, "renovated" rooms, visualisations)?
  "yes" — clear evidence in at least one photo: garbled text or logos, objects that melt together or have impossible geometry,
  windows / doors / radiators that change between photos of the same room, furniture that ignores floor, scale or shadows,
  a visible AI / "vizualizácia" label, or the listing text says so. "maybe" — concrete but not conclusive signs.
  "no" — otherwise. Good light, wide-angle lens, HDR, tidy new interiors and professional photos are normal, NOT signs of AI.
  For "yes" / "maybe" add a `red_flags` entry naming the photo numbers and what exactly looks wrong. If you can't name it, answer "no".
  Judge `score`, `furnished` and `seen` by the real photos; furniture that is only drawn in doesn't count (`furnished` = `null`
  if no real photo shows these rooms). Don't lower the score just because of "maybe".
- `seen` — things clearly visible in at least one photo: `dishwasher` (built-in ones count: an open door with racks,
  a control panel on the door edge), `washing_machine`, `air_conditioning` (indoor unit on a wall), `balcony` (balcony / loggia / terrace).
  `true` only if you actually see it; otherwise `null`. Never guess, never `false` — not being in a photo doesn't mean it's absent.
- `summary_uk` — 1–2 sentences.
- `best_photos` — numbers of the 4–5 photos that best show the apartment
  (rooms, kitchen, bathroom; not the facade or the floor plan if there are better ones).

# Language

Write all string values (`renovation`, `kitchen`, `bathroom`, `windows`, `light`, `furniture`, `red_flags`, `summary_uk`) in Ukrainian.
Follow the Ukrainian quality rules from the system prompt: natural literary Ukrainian, no surzhyk, no Russian or Slovak calques.

# Response format

Return ONLY the JSON object, with no explanations and no markdown:

{
  "score": 1-10,
  "renovation": string,
  "kitchen": string,
  "bathroom": string,
  "windows": string,
  "light": string,
  "furniture": string,
  "furnished": "yes" | "partly" | "no" | null,
  "red_flags": string[],
  "photos_look_real": boolean,
  "ai_photos": "yes" | "maybe" | "no",
  "seen": { "dishwasher": true | null, "washing_machine": true | null, "air_conditioning": true | null, "balcony": true | null },
  "summary_uk": string,
  "best_photos": number[]
}
