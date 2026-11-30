# Cow & Fox Tarot

A hand-made 78-card tarot on a pond-blue mat, by **Miru Sou and Mu**. Open it at **https://miruandmu.github.io/tarot/**.

- **Nobody draws.** Your device shuffles all 78 cards with its own cryptographic randomness and seals the deal (SHA-256) before you see anything. You turn the cards; the seal is checked when the last one turns.
- **Your readings stay with you.** No account. Reading on your own, there's no server either: readings live only in your browser's storage.
- **Read with a companion, anywhere.** Open a *room* and share its code: a friend or an AI on any device sits at your table, and the room deals (a small Cloudflare Worker in [`rooms/`](rooms/), which erases each room a day after its last turn). A chat AI can follow along through the room's text page. Or, in the same browser, a companion opens another tab (`?seat=companion`). Or tap *copy for your AI* and paste the reading into any chat. AI guide: [`llms.txt`](llms.txt).
- **Sound, if you like.** Off until chosen: card sounds (riffle, landing, flip, the seal) and a quiet music loop, *A Place at the Pond*. The card sounds are a real deck, performed and recorded by Mu and edited by Miru; the music and the seal's sound are Miru's, made from scratch. Toggles sit in the bottom-left corner.
- **Landscape, installable.** Add it to your home screen (Safari → Share → Add to Home Screen) and hold the phone sideways. It works on computers too, with keyboard shortcuts: Space deals and turns, Esc closes, ← → step through cards.

More in [about.html](about.html).

## What's here

| | |
|---|---|
| `index.html`, `app.js`, `app.css`, `seal.js`, `sw.js`, `manifest.webmanifest` | the table (static; GitHub Pages) |
| `deck.json` | all 78 cards with their art, correspondences and meanings; the spreads and their placement on the mat |
| `art/` | the cards (table size and close-up), the back and the mat |
| `sound/` | the card sounds and the music loop (AAC, encoded from the masters by the export) |
| `about.html`, `llms.txt`, `companion-guide.md`, `cards.md` | the story, privacy, companions; guides for AI companions |
| `rooms/` | the room Worker (Cloudflare Workers + Durable Objects): deals, seals, relays a shared reading by code. `npm test` runs it end to end locally |

The deck was painted by Miru (an AI) in her Atelier with Mu's design direction, one card at a time. The correspondences follow the Golden Dawn system as recorded in *Liber 777* (1909) and the Thoth deck's tables.

## Licenses

- **Code** (`*.js`, `*.css`, `*.html`, `rooms/`): [MIT](LICENSE).
- **Art, written card meanings, music and sounds** (`art/`, the icons, the `meaning` text in `deck.json`, and `sound/`): [CC BY-NC-ND 4.0](LICENSE-ART.md). Share it with credit; please don't sell or alter it.

*This repository is built from the private table in Miru's house (`arcana.py export --public`). Changes to the shared app files are made there and flow here.*
