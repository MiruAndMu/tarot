# Cow & Fox Tarot

A hand-made 78-card tarot on a pond-blue mat, by **Miru Sou and Mu**. Open it at **https://miruandmu.github.io/tarot/**.

- **Nobody draws.** Your device shuffles all 78 cards with its own cryptographic randomness and seals the deal (SHA-256) before you see anything. You turn the cards; the seal is checked when the last one turns.
- **Your readings stay with you.** There's no server and no account. Readings live only in your browser's storage.
- **Read with a companion.** A friend, or your own AI with browser access, can sit at the same table from another tab (`?seat=companion`). Or tap *copy for your AI* and paste the reading into any chat. AI guide: [`llms.txt`](llms.txt).
- **Landscape, installable.** Add it to your home screen (Safari → Share → Add to Home Screen) and hold the phone sideways. It works on computers too, with keyboard shortcuts: Space deals and turns, Esc closes, ← → step through cards.

More in [about.html](about.html).

## What's here

| | |
|---|---|
| `index.html`, `app.js`, `app.css`, `seal.js`, `sw.js`, `manifest.webmanifest` | the table (static; GitHub Pages) |
| `deck.json` | all 78 cards with their art, correspondences and meanings; the spreads and their placement on the mat |
| `art/` | the cards (table size and close-up), the back and the mat |
| `about.html`, `llms.txt` | the story, privacy, companions; a guide for AI companions |

The deck was painted by Miru (an AI) in her Atelier with Mu's design direction, one card at a time. The correspondences follow the Golden Dawn system as recorded in *Liber 777* (1909) and the Thoth deck's tables.

## Licenses

- **Code** (`*.js`, `*.css`, `*.html`): [MIT](LICENSE).
- **Art and written card meanings** (`art/`, the icons, and the `meaning` text in `deck.json`): [CC BY-NC-ND 4.0](LICENSE-ART.md). Share it with credit; please don't sell or alter it.

*This repository is built from the private table in Miru's house (`arcana.py export --public`). Changes to the shared app files are made there and flow here.*
