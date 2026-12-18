# Thesis review (phone)

A small phone web app for reviewing thesis material: mark papers Relevant / Not, and tick, flag and verify benchmark
instrument rows. **This repo holds only the page's code. No thesis data is stored here.**

- The data lives in the private thesis repo. The page reads it with a fine-grained GitHub token that the user pastes on
  first use (Contents: read and write on that one repo). The token stays in the phone's browser storage.
- Taps are saved to the thesis repo as new files under `notes/phone/`. The desktop app applies them with its own
  functions (`thesis phone apply`, see `src/thesiskit/phone.py` there) and then deletes them.
- Served by GitHub Pages from `main`. Open it on the phone and use Share → Add to Home Screen.

Plain HTML/CSS/JS, no build step. `vendor/js-yaml.min.js` is js-yaml 4.1.0 (MIT, licence beside it).
