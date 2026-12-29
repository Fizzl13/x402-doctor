# The weekly Trust City card: today's still with a caption bar, and the post text that goes with it.
#   python3 week_card.py atlas.json town.json still.png trust-city-week.jpg post.txt
# The sellers and what can be paid now come from the map of the city (/api/trust/town); what a careful agent won't pay from the
# atlas (day_totals: [go, caution, no_go, unreachable] per day, oldest first), compared with the same day a week ago. ffmpeg draws the caption (fonts-ibm-plex, the site's own font).
import json, subprocess, sys
from datetime import date

atlas_path, town_path, still, out_jpg, out_txt = sys.argv[1:6]
atlas = json.load(open(atlas_path))
days, totals = atlas["days"], atlas["day_totals"]
today = totals[-1]
week_ago = totals[-8] if len(totals) >= 8 else None
town = json.load(open(town_path))
sellers, payable = town["sellers"], town["payable"]  # the houses in the picture belong to these sellers
houses = sum(len(q["houses"]) for q in town["quarters"])
red = today[2]
day = date.fromisoformat(days[-1])
label = f"{day.day} {day.strftime('%b %Y')}"

def change(now, before):
    if before is None:
        return ""
    d = now - before
    return " (same as last week)" if d == 0 else f" ({'+' if d > 0 else '−'}{abs(d):,} since last week)"

FONT = "/usr/share/fonts/truetype/ibm-plex"
def esc(s):  # drawtext text escaping
    return s.replace("\\", "\\\\").replace(":", "\\:").replace("'", "’").replace("%", "\\%")

title = esc(f"x402 Trust City · week of {label}")
sub = esc(f"{sellers:,} sellers · {houses:,} houses · {payable:,} endpoints can be paid now")
vf = (
    "scale=1920:1080,"
    "drawbox=x=0:y=ih-220:w=iw:h=220:color=0x020708@0.78:t=fill,"
    f"drawtext=fontfile={FONT}/IBMPlexSansCondensed-SemiBold.ttf:text='{title}':fontcolor=0xe8f5f0:fontsize=64:x=72:y=h-186,"
    f"drawtext=fontfile={FONT}/IBMPlexSans-Regular.ttf:text='{sub}':fontcolor=0xa8b5b2:fontsize=33:x=72:y=h-96,"
    f"drawtext=fontfile={FONT}/IBMPlexSans-Medium.ttf:text='x402-doctor.fizzl.eu/trust/city':fontcolor=0x61f5c3:fontsize=30:x=w-tw-72:y=h-96"
)
subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", still, "-vf", vf, "-q:v", "3", out_jpg], check=True)

post = (
    f"The x402 Trust City, week of {label}.\n\n"
    f"{sellers:,} sellers of paid APIs for AI agents, a canal house on every network they sell on. Lights on: {payable:,} endpoints can be paid now.\n"
    f"Another {red:,} endpoints a careful agent won't pay{change(red, week_ago[2] if week_ago else None)}.\n\n"
    "Walk through it: https://x402-doctor.fizzl.eu/trust/city\n"
)
open(out_txt, "w").write(post)
print(post)
