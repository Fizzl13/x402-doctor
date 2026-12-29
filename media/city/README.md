# Trust City, still and video

One canal house per seller on every network, as large as its number of endpoints there (log scale), lights on when they can be
paid now, water between the networks. `/trust/city` (`public/town.html`, `public/town/`) is the city itself; the map comes from
`/api/trust/town` (`lib/trust-town.js`). The older city of towers is still at `/trust/towers` (`public/trust-city.js`).

- `still.js town.json out.png`: a 1920x1080 still of `/trust/city` as the page draws it now, in a few seconds.
  Another size and camera: see the top of the file. With it are made: the card of the week, and by hand the pictures
  `public/media/trust-town-*` (when the city changes its look, make those again, also at fizzl.eu and projects.fizzl.eu).
- `build_sellers.py atlas.json sellers.json`: today's sellers from the free `/api/trust/atlas`, for `city_hd.py`.
- `week_card.py atlas.json town.json still.png card.jpg post.txt`: caption bar and the week's post text.
- `city_hd.py`: the 10 s orbit in Blender 4.5 LTS (bpy; 5.x changed the compositor), the scene of the first video of
  20 November 2026. It draws the city from before its island, streets and water. `-- --out frames/f####` renders the 240
  frames, `-- --still 150 --out still.png` one of them.

`.github/workflows/trust-city-week.yml` makes the still, the card and the post text every Monday at 07:17 UTC and keeps
them as an artifact.
